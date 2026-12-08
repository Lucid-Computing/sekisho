"""Run the SP1 wrapper host on a verified FlashProve proof. SPEC § 3 and § 4, S1, wrapper/README.md.

The host is `sekisho-wrap` (wrapper/host). This module drives two of its commands:

    sekisho-wrap execute CASE RUN --cpv-elf ELF --agg-elf ELF
        SP1 execute mode: no proof, no spend. Prints `COMMITTED claimDigest 0x...` or `REFUSED: ...`.
    sekisho-wrap prove RUN OUTDIR --network --owner-approved-spend --cpv-elf ELF --agg-elf ELF --case CASE
            --program-vkey 0x... --stage-gas-limit N --agg-gas-limit N --max-price-per-pgu WEI
        The Groth16 wrap on the Succinct prover network. Before any request, the host checks that the
        aggregation ELF's program key is `--program-vkey` (the key the epoch's ZkVmVerifier pins, read from
        the chain), that RUN's inputs are those of CASE, and that the aggregation commits CASE's claim in
        execute mode. Prints `claimDigest 0x...` and `groth16 proof 0x...`: the proof bytes for
        `submitVerdict`.

`prepare_case` writes the CASE directory the host reads: `config/` (policy.txt, KL.bin, layout.txt),
`ivk/` (key.bin, leaf/<k>.bin), `request.req` (built from chain data), `proof` and `id.txt`. The host
writes the zero token file itself (SPEC § 2.3). The pipeline refuses a wrap whose committed digest
differs from the gate's `claimDigestOf(id, v)`.

Proving spends money. The pipeline runs `prove` only with SEKISHO_WRAP_PROVE=1, which the owner sets after
approving the spend; the host itself also refuses unless SEKISHO_ALLOW_PROVER_SPEND=yes and
NETWORK_PRIVATE_KEY are in the environment (wrapper/host/src/prove.rs). Nothing here sets those.
"""

from __future__ import annotations

import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from sekisho.claim import CONFIG_FILES
from sekisho.codec import Verdict
from sekisho.config import Config
from sekisho.features import WithdrawalContext
from sekisho.prove import ProofResult

COMMITTED_RE = re.compile(r"^COMMITTED claimDigest (0x[0-9a-fA-F]{64})\s*$", re.MULTILINE)
PROVED_DIGEST_RE = re.compile(r"^claimDigest (0x[0-9a-fA-F]{64})\s*$", re.MULTILINE)
GROTH16_RE = re.compile(r"^groth16 proof (0x[0-9a-fA-F]+)\s*$", re.MULTILINE)


class WrapError(RuntimeError):
    """The wrap could not run, or its result does not match the gate's claim."""


@dataclass(frozen=True)
class WrapResult:
    """Output of a wrap: the digest the guest committed and, after `prove`, the bytes to submit."""

    claim_digest: bytes
    proof: bytes | None
    log_path: Path


def prepare_case(
    out: Path, config_dir: Path, ivk_dir: Path, request: bytes, proof: Path, commitment_id: str
) -> Path:
    """Write the host's CASE directory (layout in the module docstring)."""
    if out.exists():
        shutil.rmtree(out)
    (out / "config").mkdir(parents=True)
    for name in CONFIG_FILES:
        src = config_dir / name
        if not src.is_file():
            raise WrapError(f"missing configuration file {src}")
        shutil.copyfile(src, out / "config" / name)
    if not (ivk_dir / "key.bin").is_file() or not (ivk_dir / "leaf").is_dir():
        raise WrapError(f"{ivk_dir} is not a public key directory (key.bin, leaf/)")
    shutil.copytree(ivk_dir, out / "ivk")
    (out / "request.req").write_bytes(request)
    shutil.copyfile(proof, out / "proof")
    (out / "id.txt").write_text(commitment_id + "\n")
    return out


def _last(regex: re.Pattern[str], text: str) -> str | None:
    found = regex.findall(text)
    return found[-1] if found else None


class Wrapper:
    """Drives `sekisho-wrap`."""

    def __init__(self, cfg: Config, timeout: float = 6 * 3600.0) -> None:
        self.cfg = cfg
        self.timeout = timeout

    def _files(self) -> tuple[Path, Path, Path]:
        cfg = self.cfg
        named = (
            ("SEKISHO_WRAPPER_HOST", cfg.wrapper_host),
            ("SEKISHO_CPV_ELF", cfg.cpv_elf),
            ("SEKISHO_AGG_ELF", cfg.agg_elf),
        )
        for var, p in named:
            if p is None or not p.is_file():
                raise WrapError(
                    f"wrapper host not ready: {var}={p} is not a file (build wrapper/, see its README)"
                )
        assert cfg.wrapper_host and cfg.cpv_elf and cfg.agg_elf
        return cfg.wrapper_host, cfg.cpv_elf, cfg.agg_elf

    def _run(self, args: list[str], log: Path) -> str:
        try:
            proc = subprocess.run(args, capture_output=True, text=True, timeout=self.timeout, check=False)
        except subprocess.TimeoutExpired as err:
            raise WrapError(f"sekisho-wrap {args[1]} timed out after {self.timeout} s") from err
        out = proc.stdout + proc.stderr
        log.write_text(" ".join(args) + "\n" + out)
        refused = next((ln for ln in out.splitlines() if ln.startswith("REFUSED")), None)
        if proc.returncode != 0 or refused:
            raise WrapError(
                f"sekisho-wrap {args[1]} exited {proc.returncode}: {refused or 'see ' + str(log)}"
            )
        return out

    def execute(self, case: Path, run: Path, expected: bytes, extra: tuple[str, ...] = ()) -> WrapResult:
        """`sekisho-wrap execute`: the guest must commit the gate's claim digest. No proving, no spend."""
        host, cpv, agg = self._files()
        log = run.parent / f"{run.name}.execute.log"
        run.mkdir(parents=True, exist_ok=True)
        args = [
            str(host),
            "execute",
            str(case),
            str(run),
            "--cpv-elf",
            str(cpv),
            "--agg-elf",
            str(agg),
            *extra,
        ]
        out = self._run(args, log)
        got = _last(COMMITTED_RE, out)
        if got is None:
            raise WrapError(f"sekisho-wrap execute printed no COMMITTED claimDigest; see {log}")
        if bytes.fromhex(got[2:]) != expected:
            raise WrapError(f"guest committed {got}, the gate expects 0x{expected.hex()}")
        return WrapResult(expected, None, log)

    def prove(self, case: Path, run: Path, expected: bytes, program_vkey: bytes) -> WrapResult:
        """`sekisho-wrap prove`: the Groth16 wrap. Refused unless SEKISHO_WRAP_PROVE=1 (spend approved).

        `program_vkey` is the key the gate's ZkVmVerifier pins; the host refuses an ELF with another key
        before spending."""
        if len(program_vkey) != 32 or program_vkey == bytes(32):
            raise WrapError(
                "no program key: the epoch's verifier must be a ZkVmVerifier with PROGRAM_VKEY set"
            )
        cfg = self.cfg
        if not cfg.wrap_prove:
            raise WrapError(
                "proving the wrap is off: it needs prover network spend and the owner's approval "
                "(set SEKISHO_WRAP_PROVE=1 once approved)"
            )
        limits = (cfg.wrap_stage_gas_limit, cfg.wrap_agg_gas_limit, cfg.wrap_max_price_per_pgu)
        if None in limits:
            raise WrapError(
                "set SEKISHO_WRAP_STAGE_GAS_LIMIT, SEKISHO_WRAP_AGG_GAS_LIMIT and "
                "SEKISHO_WRAP_MAX_PRICE_PER_PGU (the approved spend caps)"
            )
        host, cpv, agg = self._files()
        outdir = run.parent / f"{run.name}.prove"
        log = run.parent / f"{run.name}.prove.log"
        args = [
            str(host), "prove", str(run), str(outdir), "--network", "--owner-approved-spend",
            "--cpv-elf", str(cpv), "--agg-elf", str(agg), "--case", str(case),
            "--program-vkey", "0x" + program_vkey.hex(),
            "--stage-gas-limit", str(limits[0]), "--agg-gas-limit", str(limits[1]),
            "--max-price-per-pgu", str(limits[2]),
        ]  # fmt: skip
        out = self._run(args, log)
        got, proof = _last(PROVED_DIGEST_RE, out), _last(GROTH16_RE, out)
        if got is None or proof is None:
            raise WrapError(f"sekisho-wrap prove printed no claimDigest or groth16 proof; see {log}")
        if bytes.fromhex(got[2:]) != expected:
            raise WrapError(f"the wrap commits {got}, the gate expects 0x{expected.hex()}")
        data = bytes.fromhex(proof[2:])
        (run.parent / f"{run.name}.wrapped-proof").write_bytes(data)
        return WrapResult(expected, data, log)

    def wrap(self, ctx: WithdrawalContext, result: ProofResult, job_dir: Path, program_vkey: bytes) -> bytes:
        """Execute then prove the wrap of a verified proof; return the bytes for submitVerdict.

        `program_vkey`: the epoch verifier's PROGRAM_VKEY (`Contracts.program_vkey`)."""
        if result.proof_path is None or result.verify is None or not result.verify.accepted:
            raise WrapError("refused: the proof has not passed cp_verify (verify before wrapping)")
        cfg = self.cfg
        if cfg.fp_config_dir is None or cfg.fp_ivk_dir is None or cfg.commitment_id is None:
            raise WrapError("set SEKISHO_FP_CONFIG_DIR, SEKISHO_FP_IVK_DIR and SEKISHO_COMMITMENT_ID")
        v: Verdict = result.verdict
        expected = ctx.requests[v].claim_digest
        name = f"wrap-w{ctx.id}-{v.name}"
        case = prepare_case(
            job_dir / f"{name}.case",
            cfg.fp_config_dir,
            cfg.fp_ivk_dir,
            ctx.requests[v].file_bytes,
            result.proof_path,
            cfg.commitment_id,
        )
        run = job_dir / f"{name}.run"
        self.execute(case, run, expected)
        res = self.prove(case, run, expected, program_vkey)
        assert res.proof is not None
        return res.proof
