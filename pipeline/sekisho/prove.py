"""Prover backends and the local proof check. SPEC § 3.

Rules this module keeps:

- The model's output decides the verdict, never the pipeline. The `local` backend hands both candidate
  requests (CLEAN and FLAG at position P) to `cp_prove`. Under exact match a proof exists only for the
  tokens the committed model produces, so at most one candidate is proved, and that one is the verdict.
  If neither is proved, the job fails and the withdrawal takes the slow path.
- Verify before wrapping. Every FlashProve proof runs through the pinned `cp_verify` (exit 0, last line
  `YES`, a `covered:` line with our r and e, `sh=8`, exact match) before the wrapper sees it.
- The `mock` backend is a stand-in for Anvil demos and tests: a fixed rule on the stored features
  decides, labelled as such. It makes no proof. Its verdicts go only to MockVerifier, and every line
  that shows one says route=mock and "not verified by proof".

Backends: mock, fixtures (sekisho.fixtures), local (cp_prove on a GPU host), gateway (not implemented),
offline (no prover: scenario D4).
"""

from __future__ import annotations

import os
import struct
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from sekisho import codec
from sekisho.claim import config_hash
from sekisho.codec import Features, Verdict
from sekisho.config import ANVIL_CHAIN_ID, Config
from sekisho.features import WithdrawalContext

NOT_VERIFIED = "not verified by proof"
MOCK_LABEL = "mock-rule-v1: a fixed rule on the stored features standing in for the model; not Maverick"
ZERO_TOKEN_FILE = codec.token_file_bytes()


class ProverUnavailable(RuntimeError):
    """The backend cannot prove now (not configured, offline). The withdrawal waits for the keeper."""


class ProofFailed(RuntimeError):
    """The prover ran but produced no usable proof: the model's reply is neither verdict."""


class VerifyError(RuntimeError):
    """cp_verify refused the proof, or the check could not run as required."""


@dataclass(frozen=True)
class VerifyResult:
    """One cp_verify call."""

    accepted: bool
    exit_code: int
    last_line: str
    covered: str | None
    seconds: float
    log_path: Path
    reason: str

    def to_json(self) -> dict[str, object]:
        """JSON form for the journal."""
        return {
            "accepted": self.accepted,
            "exit": self.exit_code,
            "last_line": self.last_line,
            "covered": self.covered,
            "seconds": round(self.seconds, 3),
            "log": str(self.log_path),
            "reason": self.reason,
        }


@dataclass
class ProofResult:
    """What a backend returns for one withdrawal."""

    verdict: Verdict
    backend: str
    model_label: str
    mock: bool  # True: the verdict came from the stand-in rule, there is no proof at all
    request_path: Path | None = None
    token_file: Path | None = None
    proof_path: Path | None = None  # FlashProve proof
    wrapped_proof: bytes | None = None  # precomputed bytes for submitVerdict, if any
    verify: VerifyResult | None = None
    notes: list[str] = field(default_factory=list)


class Backend(Protocol):
    """A prover backend."""

    name: str

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        """Return the model's verdict for `ctx` with its proof, or raise."""
        ...


def write_job_files(ctx: WithdrawalContext, job_dir: Path) -> dict[Verdict, Path]:
    """Write both candidate request files and the zero token file into `job_dir`."""
    job_dir.mkdir(parents=True, exist_ok=True)
    paths: dict[Verdict, Path] = {}
    for v, req in ctx.requests.items():
        p = job_dir / f"w{ctx.id}-{v.name}.req"
        p.write_bytes(req.file_bytes)
        paths[v] = p
    (job_dir / "zero.y").write_bytes(ZERO_TOKEN_FILE)
    return paths


def request_range(request_file: bytes) -> tuple[int, int]:
    """r and e: the last two uint32 little-endian words of a request file."""
    r, e = struct.unpack("<2I", request_file[-8:])
    return int(r), int(e)


# ---------------------------------------------------------------------- cp_verify


def run_cp_verify(
    cp_verify: Path,
    config_dir: Path,
    ivk_dir: Path,
    request: Path,
    token_file: Path,
    proof: Path,
    commitment_id: str,
    threads: int = 4,
    log_path: Path | None = None,
    timeout: float = 900.0,
) -> VerifyResult:
    """Run the pinned cp_verify once, as scripts/gpu/60_verify_and_negative.sh does.

    Accepts only exit 0, last non-blank line exactly `YES`, and a `covered:` line that names the
    request's own r and e, `sh=8` and `policy=exact-match` (FlashProve docs/verifying.md, "When to
    accept", points 4 and 5).
    """
    if not cp_verify.is_file() or not os.access(cp_verify, os.X_OK):
        raise VerifyError(f"cp_verify not found or not executable: {cp_verify}")
    r, e = request_range(request.read_bytes())
    cmd = [
        str(cp_verify),
        str(config_dir),
        str(ivk_dir),
        str(request),
        str(token_file),
        str(proof),
        "-id",
        commitment_id,
        "-j",
        str(threads),
    ]
    log = log_path or proof.with_suffix(".verify.log")
    start = time.monotonic()
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as err:
        raise VerifyError(f"cp_verify timed out after {timeout} s") from err
    seconds = time.monotonic() - start
    out = proc.stdout + proc.stderr
    log.write_text(" ".join(cmd) + "\n" + out)
    lines = [ln for ln in out.splitlines() if ln.strip()]
    last = lines[-1].strip() if lines else ""
    covered = next((ln for ln in reversed(lines) if ln.startswith("covered: ")), None)
    if proc.returncode != 0 or last != "YES":
        reason = f"exit {proc.returncode}, last line {last!r}"
        return VerifyResult(False, proc.returncode, last, covered, seconds, log, reason)
    if covered is None or not covered.startswith(f"covered: r={r} e={e} "):
        return VerifyResult(False, 0, last, covered, seconds, log, f"covered: line does not name r={r} e={e}")
    if " sh=8 " not in covered or " policy=exact-match " not in covered:
        return VerifyResult(False, 0, last, covered, seconds, log, "covered: line is not sh=8, exact match")
    return VerifyResult(True, 0, last, covered, seconds, log, "YES, exact match, our r and e")


def verify_for_withdrawal(
    cfg: Config, ctx: WithdrawalContext, verdict: Verdict, proof: Path, job_dir: Path
) -> VerifyResult:
    """cp_verify a proof of `ctx`'s request for `verdict`, against the epoch's own modelId.

    Uses the request file the pipeline built from chain data (never one that came with the proof) and
    the zero token file (e < T). Raises VerifyError if the check cannot run or refuses the proof.
    """
    missing = [
        n
        for n, v in (
            ("SEKISHO_CP_VERIFY", cfg.cp_verify),
            ("SEKISHO_FP_CONFIG_DIR", cfg.fp_config_dir),
            ("SEKISHO_FP_IVK_DIR", cfg.fp_ivk_dir),
            ("SEKISHO_COMMITMENT_ID", cfg.commitment_id),
        )
        if v is None
    ]
    if missing:
        raise VerifyError(f"cannot verify before wrapping: set {', '.join(missing)}")
    assert cfg.cp_verify and cfg.fp_config_dir and cfg.fp_ivk_dir and cfg.commitment_id
    if bytes.fromhex(cfg.commitment_id) != ctx.epoch.model_id:
        raise VerifyError(
            f"SEKISHO_COMMITMENT_ID {cfg.commitment_id} is not the modelId of epoch {ctx.epoch.index} "
            f"(0x{ctx.epoch.model_id.hex()}): the gate would refuse this claim"
        )
    local_ch = config_hash(cfg.fp_config_dir)
    if local_ch != ctx.epoch.config_hash:
        raise VerifyError(
            f"configHash of {cfg.fp_config_dir} is 0x{local_ch.hex()}, epoch {ctx.epoch.index} pins "
            f"0x{ctx.epoch.config_hash.hex()}: the gate would refuse this claim"
        )
    job_dir.mkdir(parents=True, exist_ok=True)
    req = job_dir / f"w{ctx.id}-{verdict.name}.req"
    req.write_bytes(ctx.requests[verdict].file_bytes)
    y = job_dir / "zero.y"
    y.write_bytes(ZERO_TOKEN_FILE)
    res = run_cp_verify(
        cfg.cp_verify,
        cfg.fp_config_dir,
        cfg.fp_ivk_dir,
        req,
        y,
        proof,
        cfg.commitment_id,
        cfg.verify_threads,
        log_path=job_dir / f"w{ctx.id}-{verdict.name}.verify.log",
    )
    if not res.accepted:
        raise VerifyError(
            f"cp_verify refused the proof for withdrawal {ctx.id}, {verdict.name}: {res.reason}"
        )
    return res


# ---------------------------------------------------------------------- mock


@dataclass(frozen=True)
class MockModel:
    """Stand-in for the model on Anvil: a fixed, published rule on the stored features.

    FLAG (Verdict.Suspicious) when the withdrawal is large against the bridge's balance, or the token's
    outflow in the hour or the day is high, or many withdrawals arrive in one hour. Not Maverick: it
    exists so the chain side runs end to end before real proofs exist.
    """

    amount_bps: int = 500
    outflow_1h_bps: int = 1_000
    outflow_24h_bps: int = 2_000
    count_1h: int = 20
    label: str = MOCK_LABEL

    def decide(self, f: Features) -> Verdict:
        """The stand-in verdict."""
        flagged = (
            f.amount_bps >= self.amount_bps
            or f.outflow_1h_bps >= self.outflow_1h_bps
            or f.outflow_24h_bps >= self.outflow_24h_bps
            or f.count_1h >= self.count_1h
        )
        return Verdict.SUSPICIOUS if flagged else Verdict.CLEAN


class MockBackend:
    """Anvil only: the stand-in rule decides; no proof is made. Route must be mock."""

    name = "mock"

    def __init__(self, model: MockModel | None = None) -> None:
        self.model = model or MockModel()

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        """Decide with the stand-in rule. Refuses outside Anvil or on a real verifier route."""
        if ctx.chain_id != ANVIL_CHAIN_ID or not ctx.mock_route:
            raise ProverUnavailable(
                f"mock backend refused: chain {ctx.chain_id}, route {ctx.route}; "
                "it serves MockVerifier on Anvil only"
            )
        paths = write_job_files(ctx, job_dir)
        v = self.model.decide(ctx.features)
        return ProofResult(
            verdict=v,
            backend=self.name,
            model_label=self.model.label,
            mock=True,
            request_path=paths[v],
            token_file=job_dir / "zero.y",
            notes=[f"route=mock: {NOT_VERIFIED}; verdict from {self.model.label}"],
        )


class OfflineBackend:
    """No prover answers (scenario D4). Every job waits; the keeper escalates after GRACE."""

    name = "offline"

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        """Always raises ProverUnavailable."""
        raise ProverUnavailable(
            f"prover offline: no verdict for withdrawal {ctx.id}; the keeper escalates after GRACE"
        )


class GatewayBackend:
    """A FlashProve proving gateway (SPEC § 3, for example Akashi). Not implemented: no API is pinned."""

    name = "gateway"

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        """Always raises ProverUnavailable."""
        raise ProverUnavailable("gateway backend not implemented: no proving gateway API is pinned yet")


# ---------------------------------------------------------------------- local (cp_prove)


def cp_prove_command(
    cp_prove: Path, isk_dir: Path, public_seed: Path, in_dir: Path, out_dir: Path, in_step: int = 1
) -> list[str]:
    """The cp_prove one-batch call of scripts/gpu/50_prove.sh (FlashProve docs/service.md).

    Run it with HOME and TMPDIR set to private directories, as 50_prove.sh does.
    """
    return [
        str(cp_prove),
        "-isk",
        str(isk_dir),
        "-public-weights",
        str(public_seed),
        "-in",
        str(in_dir),
        "-out",
        str(out_dir),
        "-in-step",
        str(in_step),
        "-memory",
        "lean",
    ]


class LocalBackend:
    """FlashProve cp_prove on a GPU host, then the pinned cp_verify. SPEC § 3, scripts/gpu.

    Both candidate requests go into one batch. Exactly one may come back with a proof; that one is the
    model's verdict. Never run on this project's dev machines: cp_prove needs an H100 and the committed
    weights (scripts/gpu/README.md).
    """

    name = "local"

    def __init__(self, cfg: Config, timeout: float = 3600.0) -> None:
        self.cfg = cfg
        self.timeout = timeout

    def command(self, in_dir: Path, out_dir: Path) -> list[str]:
        """The cp_prove command for a job directory. Raises ProverUnavailable if not configured."""
        cfg = self.cfg
        if cfg.cp_prove is None or cfg.fp_isk_dir is None or cfg.fp_public_seed is None:
            raise ProverUnavailable(
                "local backend needs SEKISHO_CP_PROVE, SEKISHO_FP_ISK_DIR and "
                "SEKISHO_FP_PUBLIC_SEED (GPU host)"
            )
        return cp_prove_command(cfg.cp_prove, cfg.fp_isk_dir, cfg.fp_public_seed, in_dir, out_dir, 1)

    def prove(self, ctx: WithdrawalContext, job_dir: Path) -> ProofResult:
        """Prove both candidates, keep the one the model produced, verify it with cp_verify."""
        run = job_dir / f"prove-{int(time.time())}"
        in_dir, out_dir, home, tmp = run / "in", run / "out", run / "home", run / "tmp"
        cmd = self.command(in_dir, out_dir)
        assert self.cfg.cp_prove is not None
        if not self.cfg.cp_prove.is_file():
            raise ProverUnavailable(f"cp_prove not found: {self.cfg.cp_prove}")
        for d in (in_dir, home, tmp):
            d.mkdir(parents=True, exist_ok=True)
        names = {v: f"w{ctx.id}-{v.name}" for v in ctx.requests}
        for v, req in ctx.requests.items():
            (in_dir / f"{names[v]}.req").write_bytes(req.file_bytes)
        (run / "command.txt").write_text(f"HOME={home} TMPDIR={tmp} " + " ".join(cmd) + "\n")
        env = {**os.environ, "HOME": str(home), "TMPDIR": str(tmp)}
        try:
            proc = subprocess.run(
                cmd, env=env, capture_output=True, text=True, timeout=self.timeout, check=False
            )
        except subprocess.TimeoutExpired as err:
            raise ProofFailed(f"cp_prove timed out after {self.timeout} s") from err
        (run / "cp_prove.log").write_text(proc.stdout + proc.stderr)
        if proc.returncode != 0:
            raise ProofFailed(f"cp_prove exited {proc.returncode}; see {run / 'cp_prove.log'}")
        proved = [v for v in ctx.requests if (out_dir / f"{names[v]}.proof").is_file()]
        if len(proved) != 1:
            got = ", ".join(v.name for v in proved) or "none"
            raise ProofFailed(
                f"withdrawal {ctx.id}: expected exactly one proved candidate, got {got}; "
                "the model's reply is not a verdict followed by the end token, or a range condition failed"
            )
        v = proved[0]
        proof = out_dir / f"{names[v]}.proof"
        y = out_dir / f"{names[v]}.y"
        if y.is_file() and y.read_bytes() != ZERO_TOKEN_FILE:
            raise ProofFailed(f"{y} is not four zero bytes (e < T)")
        res = verify_for_withdrawal(self.cfg, ctx, v, proof, job_dir)
        return ProofResult(
            verdict=v,
            backend=self.name,
            model_label="committed model via cp_prove (exact match)",
            mock=False,
            request_path=in_dir / f"{names[v]}.req",
            token_file=job_dir / "zero.y",
            proof_path=proof,
            verify=res,
        )


def make_backend(cfg: Config, ctx_route: str, chain_id: int) -> Backend:
    """The backend named by the configuration. `auto`: mock on an Anvil MockVerifier, else fixtures."""
    name = cfg.backend
    if name == "auto":
        name = "mock" if (ctx_route == "mock" and chain_id == ANVIL_CHAIN_ID) else "fixtures"
    if name == "mock":
        return MockBackend()
    if name == "offline":
        return OfflineBackend()
    if name == "gateway":
        return GatewayBackend()
    if name == "local":
        return LocalBackend(cfg)
    if name == "fixtures":
        # Imported here: sekisho.fixtures imports this module.
        from sekisho.fixtures import FixturesBackend

        return FixturesBackend(cfg)
    raise ValueError(f"unknown backend {name}")
