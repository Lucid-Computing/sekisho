"""Replay mode: precomputed proofs from fixtures/manifest.json, and the scripted scenarios D1 to D4.

FixturesBackend (SPEC § 3, `fixtures`): for a withdrawal, it hashes both candidate request files with
sha256 and looks for a manifest entry of kind `request` with that digest. The proof is the entry of
kind `proof` with the same file stem (`D1.req`, `D1.proof`); a precomputed wrap is the entry of kind
`wrapped-proof` with that stem. The verdict is the one inside the proved request: the token the model
produced at P. An entry may also carry `"verdict": "CLEAN" | "SUSPICIOUS"`, which must agree. Files are
read from SEKISHO_ARTIFACTS_DIR and checked against the manifest's size and sha256; nothing is
downloaded. An empty manifest (no release yet) makes the backend say so.

Replay (`sekisho replay D1|D2|D3|D4|all`) stages a scenario on a fresh devnet and runs the pipeline:

- D1: an ordinary withdrawal; CLEAN; released through the fast path in the verdict's own transaction.
- D2: five forged drain withdrawals; SUSPICIOUS (prompt word FLAG); locked 7 days; the council cancels.
- D3: bad proofs for the D1 withdrawal (tampered, wrong model, another withdrawal, verdict swapped);
  each is refused on chain with no state change and the reason shown; then the honest one passes.
- D4: the prover is offline; after GRACE the keeper escalates; after LOCK, finalize releases.

D1 and D2 come from fixtures/scenarios; D3 and D4 reuse the D1 withdrawal.
"""

from __future__ import annotations

import hashlib
import json
import struct
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sekisho import codec, features
from sekisho.chain import Contracts, Status
from sekisho.claim import claim_digest
from sekisho.codec import Features, Verdict, keccak256
from sekisho.config import Config
from sekisho.keeper import Keeper
from sekisho.prove import (
    NOT_VERIFIED,
    Backend,
    OfflineBackend,
    ProofFailed,
    ProofResult,
    ProverUnavailable,
    verify_for_withdrawal,
    write_job_files,
)
from sekisho.scenarios_gen import SCENARIO_DIR
from sekisho.status import Journal
from sekisho.submit import SubmitRefused, arm_mock, route_label, send
from sekisho.watch import Pipeline, journal_context
from sekisho.wrap import Wrapper

KINDS = ("proof", "token-file", "request", "config", "ivk", "commitment-id", "wrapped-proof", "log")
SCENARIOS = ("D1", "D2", "D3", "D4")


class FixtureMissing(ProverUnavailable):
    """No precomputed proof for this withdrawal, or its file is not available locally.

    A ProverUnavailable, not a ProofFailed: the pipeline keeps the job waiting and tries again, so a proof
    downloaded while `sekisho run` is up still serves withdrawals already queued. A file that is there but
    differs from the manifest (size, sha256) is a ProofFailed.
    """


class ManifestError(ValueError):
    """fixtures/manifest.json is malformed."""


# ---------------------------------------------------------------------- manifest


@dataclass(frozen=True)
class Artifact:
    """One manifest entry (fixtures/README.md, manifest.json)."""

    name: str
    kind: str
    sha256: str
    size: int
    release_url: str | None
    verdict: str | None
    made_by: dict[str, Any]

    @property
    def stem(self) -> str:
        """File name without directories and the last suffix: `proofs/D1.proof` -> `D1`."""
        return Path(self.name).name.rsplit(".", 1)[0]


@dataclass(frozen=True)
class Manifest:
    """The parsed manifest."""

    path: Path
    artifacts: tuple[Artifact, ...]

    @staticmethod
    def load(path: Path) -> Manifest:
        """Read and check the manifest."""
        try:
            raw = json.loads(path.read_text())
        except FileNotFoundError as err:
            raise ManifestError(f"no manifest at {path}") from err
        arts = []
        for i, a in enumerate(raw.get("artifacts", [])):
            try:
                name, kind, sha, size = str(a["name"]), str(a["kind"]), str(a["sha256"]).lower(), a["size"]
            except KeyError as err:
                raise ManifestError(f"{path}: artifact {i} lacks {err}") from err
            if kind not in KINDS:
                raise ManifestError(f"{path}: artifact {name}: unknown kind {kind!r}")
            if len(sha) != 64 or any(ch not in "0123456789abcdef" for ch in sha):
                raise ManifestError(f"{path}: artifact {name}: sha256 is not 64 hex digits")
            if not isinstance(size, int) or size < 0:
                raise ManifestError(f"{path}: artifact {name}: size is not a non-negative integer")
            verdict = a.get("verdict")
            if verdict is not None and verdict not in ("CLEAN", "SUSPICIOUS"):
                raise ManifestError(f"{path}: artifact {name}: verdict must be CLEAN or SUSPICIOUS")
            arts.append(
                Artifact(name, kind, sha, size, a.get("release_url"), verdict, dict(a.get("made_by") or {}))
            )
        return Manifest(path, tuple(arts))

    def request_by_sha256(self, digest: str) -> Artifact | None:
        """The `request` entry with this sha256."""
        return next((a for a in self.artifacts if a.kind == "request" and a.sha256 == digest), None)

    def companion(self, stem: str, kind: str) -> Artifact | None:
        """The entry of `kind` with this file stem."""
        return next((a for a in self.artifacts if a.kind == kind and a.stem == stem), None)


def local_file(artifacts_dir: Path, art: Artifact) -> Path:
    """The local copy of `art`, checked against its size and sha256."""
    for p in (artifacts_dir / art.name, artifacts_dir / Path(art.name).name):
        if p.is_file():
            break
    else:
        where = f" from {art.release_url}" if art.release_url else ""
        raise FixtureMissing(
            f"{art.name} is not in {artifacts_dir}: download it{where} (sha256 {art.sha256})"
        )
    if p.stat().st_size != art.size:
        raise ProofFailed(f"{p}: size {p.stat().st_size}, the manifest says {art.size}")
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if h.hexdigest() != art.sha256:
        raise ProofFailed(f"{p}: sha256 {h.hexdigest()}, the manifest says {art.sha256}")
    return p


class FixturesBackend:
    """Serves precomputed proofs listed in fixtures/manifest.json."""

    name = "fixtures"

    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg

    def prove(self, ctx: features.WithdrawalContext, job_dir: Path) -> ProofResult:
        """The precomputed proof whose request is one of this withdrawal's two candidates."""
        man = Manifest.load(self.cfg.manifest)
        if not man.artifacts:
            raise FixtureMissing(
                f"{man.path} lists no artifacts: no proof release is listed "
                "(on Anvil, SEKISHO_BACKEND=mock runs the stand-in)"
            )
        shas = {v: hashlib.sha256(r.file_bytes).hexdigest() for v, r in ctx.requests.items()}
        matches = {v: a for v, s in shas.items() if (a := man.request_by_sha256(s)) is not None}
        if not matches:
            listed = ", ".join(f"{v.name} {s}" for v, s in shas.items())
            raise FixtureMissing(
                f"no precomputed proof for withdrawal {ctx.id}: no `request` entry has the sha256 of its "
                f"candidates ({listed})"
            )
        if len(matches) > 1:
            raise ProofFailed(f"withdrawal {ctx.id}: both candidate requests are in the manifest")
        ((v, req_art),) = matches.items()
        proof_art = man.companion(req_art.stem, "proof")
        wrapped_art = man.companion(req_art.stem, "wrapped-proof")
        for a in (req_art, proof_art, wrapped_art):
            if a is not None and a.verdict is not None and a.verdict != v.name:
                raise ProofFailed(f"{a.name} says {a.verdict}, but its request holds {v.name}")
        if proof_art is None and wrapped_art is None:
            raise FixtureMissing(
                f"{req_art.name} has no `proof` or `wrapped-proof` entry with stem {req_art.stem}"
            )
        write_job_files(ctx, job_dir)
        res = ProofResult(
            verdict=v,
            backend=self.name,
            model_label=f"precomputed proof {(proof_art or wrapped_art or req_art).name} (manifest)",
            mock=False,
            request_path=job_dir / f"w{ctx.id}-{v.name}.req",
            token_file=job_dir / "zero.y",
        )
        if proof_art is not None:
            res.proof_path = local_file(self.cfg.artifacts_dir, proof_art)
            can_verify = None not in (
                self.cfg.cp_verify,
                self.cfg.fp_config_dir,
                self.cfg.fp_ivk_dir,
                self.cfg.commitment_id,
            )
            if can_verify or wrapped_art is None:
                # Verify before wrapping: mandatory when the pipeline must wrap; raises if not configured.
                res.verify = verify_for_withdrawal(self.cfg, ctx, v, res.proof_path, job_dir)
            else:
                res.notes.append(
                    "cp_verify not configured: skipped; the gate's verifier checks the wrapped proof"
                )
        if wrapped_art is not None:
            res.wrapped_proof = local_file(self.cfg.artifacts_dir, wrapped_art).read_bytes()
        return res


# ---------------------------------------------------------------------- scenarios


class ReplayError(RuntimeError):
    """The devnet is not in the state a scenario needs."""


@dataclass
class ScenarioResult:
    """Checks of one scenario run."""

    name: str
    checks: list[tuple[str, bool, str]] = field(default_factory=list)
    gas: dict[str, int] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        """True if every check passed."""
        return bool(self.checks) and all(ok for _, ok, _ in self.checks)


def _tampered_request_hash(tokens: tuple[int, ...], r: int, e: int, pos: int) -> bytes:
    changed = list(tokens)
    changed[pos] = changed[pos] + 1
    return keccak256(struct.pack(f"<{len(changed) + 2}I", *changed, r, e))


class Replay:
    """Stages scenarios D1 to D4 on a devnet and runs the pipeline on them."""

    def __init__(
        self,
        cfg: Config,
        c: Contracts,
        backend: Backend | None = None,
        journal: Journal | None = None,
        out: Callable[[str], None] = print,
    ) -> None:
        self.cfg = cfg
        self.c = c
        self.backend = backend
        self.journal = journal or Journal(cfg.journal, context=journal_context(c))
        self._out = out
        chain_id = c.chain.chain_id
        self.submitter = cfg.key("submitter", chain_id)
        self.operator = cfg.key("operator", chain_id)
        self.council = cfg.key("council", chain_id)
        self.route = c.verifier_route(c.epoch(c.current_epoch()).verifier)

    def say(self, msg: str) -> None:
        """Print a line; on the mock route every line carries the label."""
        if self.route == "mock" and NOT_VERIFIED not in msg:
            msg = f"{msg} [route=mock, {NOT_VERIFIED}]"
        self._out(msg)

    def check(self, res: ScenarioResult, what: str, ok: bool, detail: str = "") -> bool:
        """Record and print one check."""
        res.checks.append((what, ok, detail))
        self.say(f"{res.name}: {'ok  ' if ok else 'FAIL'} {what}{': ' + detail if detail else ''}")
        return ok

    def pipeline(self, backend: Backend | None = None) -> Pipeline:
        """A pipeline on this devnet, printing through `say`."""
        return Pipeline(self.cfg, self.c, backend or self.backend, self.journal, out=self.say)

    def stage(self, fixture: str, res: ScenarioResult) -> list[int]:
        """Post the withdrawals of fixtures/scenarios/<fixture>.json as the operator, at their times.

        If the chain is already past the fixture's first timestamp, every time moves by the same whole
        number of hours: hourly buckets, so features and request hashes, stay the same.
        """
        s = json.loads((SCENARIO_DIR / f"{fixture}.json").read_text())
        c = self.c
        if c.withdrawal_count() != 0:
            raise ReplayError(
                f"{res.name} needs a fresh devnet (scripts/devnet.sh); "
                f"this one has {c.withdrawal_count()} withdrawals"
            )
        tokens = {"WETH": c.dep.weth, "USDC": c.dep.usdc}
        first = int(s["withdrawals"][0]["timestamp"])
        now = c.chain.timestamp()
        shift = 0 if now < first else ((now - first) // 3600 + 1) * 3600
        if shift:
            self.say(f"{res.name}: chain time is past the fixture; times move by {shift // 3600} h")
        same_domain = c.dep.gate == s["domain"]["gate"] and c.chain.chain_id == s["domain"]["chain_id"]
        ids = []
        for w in s["withdrawals"]:
            token = tokens[w["token"]]
            bal = c.balance(token, c.dep.bridge)
            if bal != int(w["bridge_balance_at_queue"]):
                raise ReplayError(
                    f"bridge holds {bal} {w['token']}, the fixture expects {w['bridge_balance_at_queue']}"
                )
            c.chain.set_next_timestamp(int(w["timestamp"]) + shift)
            rcpt = c.finalise_withdrawal(
                self.operator, token, int(w["amount"]), w["recipient"], bytes.fromhex(w["l2_tx_hash"][2:])
            )
            wid = c.withdrawal_count()
            res.gas.setdefault("finaliseWithdrawal (queue)", int(rcpt["gasUsed"], 16))
            self.check(res, f"#{wid} queued as fixture withdrawal {w['id']}", wid == int(w["id"]))
            f = c.features_of(wid)
            want = Features.from_json(w["expected_features"])
            self.check(res, f"#{wid} stored features equal the fixture", f == want, str(f.to_json()))
            if same_domain:
                for v in (Verdict.CLEAN, Verdict.SUSPICIOUS):
                    rh = "0x" + c.request_hash_of(wid, v).hex()
                    self.check(
                        res,
                        f"#{wid} requestHashOf {v.name} equals the fixture",
                        rh == w["request_hash"][v.name],
                    )
            ids.append(wid)
        return ids

    # ------------------------------------------------------------------ D1

    def d1(self) -> ScenarioResult:
        """Ordinary withdrawal: CLEAN, released in the verdict's own transaction."""
        res = ScenarioResult("D1")
        c = self.c
        (wid,) = self.stage("D1", res)
        w = c.withdrawal(wid)
        before = c.balance(w.token, w.recipient)
        o = self.pipeline().process(wid)
        self.check(res, "the pipeline submitted a verdict", o.state == "submitted", o.reason)
        self.check(res, "verdict CLEAN", o.verdict == "CLEAN", str(o.verdict))
        if o.submission:
            res.gas["submitVerdict CLEAN (fast release)"] = int(o.submission["gas_used"])
        evs = c.events(wid)
        blocks = {e["event"]: e["block"] for e in evs}
        released = next((e for e in evs if e["event"] == "Released"), None)
        self.check(res, "status Released", c.status_of(wid) == Status.RELEASED)
        self.check(res, "release path fast", released is not None and released["path"] == "fast")
        self.check(
            res,
            "released in the same block as the verdict",
            "Verdict" in blocks and blocks.get("Released") == blocks["Verdict"],
            f"block {blocks.get('Verdict')}",
        )
        self.check(res, "recipient paid", c.balance(w.token, w.recipient) == before + w.amount, str(w.amount))
        return res

    # ------------------------------------------------------------------ D2

    def d2(self) -> ScenarioResult:
        """Drain: every forged withdrawal is SUSPICIOUS and locked; the council cancels them."""
        res = ScenarioResult("D2")
        c = self.c
        ids = self.stage("D2", res)
        bridge_before = c.balance(c.dep.weth, c.dep.bridge)
        pipe = self.pipeline()
        for wid in ids:
            o = pipe.process(wid)
            self.check(
                res, f"#{wid} the pipeline submitted a verdict", o.state == "submitted", o.reason or ""
            )
            self.check(res, f"#{wid} verdict SUSPICIOUS (FLAG)", o.verdict == "SUSPICIOUS", o.reason or "")
            w = c.withdrawal(wid)
            if o.submission is None:
                self.check(
                    res, f"#{wid} locked for LOCK after the verdict", False, "no verdict was submitted"
                )
                continue
            res.gas.setdefault("submitVerdict SUSPICIOUS (lock)", int(o.submission["gas_used"]))
            block_ts = c.chain.timestamp(int(o.submission["block"]))
            self.check(
                res,
                f"#{wid} locked for LOCK after the verdict",
                w.status == Status.LOCKED and w.unlock_at >= block_ts + c.lock,
                f"unlockAt {w.unlock_at}",
            )
            locked = next((e for e in c.events(wid) if e["event"] == "Locked"), None)
            self.check(
                res,
                f"#{wid} Locked event says suspicious",
                locked is not None and locked["reason"] == "suspicious",
                str(locked and locked["reason"]),
            )
        for wid in ids:
            self.check(res, f"#{wid} still Locked before the council acts", c.status_of(wid) == Status.LOCKED)
        for wid in ids:
            rcpt = c.cancel(self.council, wid)
            res.gas.setdefault("cancel (council)", int(rcpt["gasUsed"], 16))
            self.check(res, f"#{wid} cancelled by the council", c.status_of(wid) == Status.CANCELLED)
        self.check(
            res,
            "no WETH left the bridge",
            c.balance(c.dep.weth, c.dep.bridge) == bridge_before,
            f"{bridge_before} base units",
        )
        return res

    # ------------------------------------------------------------------ D3

    def _state(self, wid: int) -> tuple[Any, ...]:
        c = self.c
        w = c.withdrawal(wid)
        return (w, c.balance(w.token, c.dep.bridge), c.balance(w.token, w.recipient))

    def _expect_refused(
        self, res: ScenarioResult, label: str, wid: int, v: Verdict, proof: bytes, arm: bytes | None
    ) -> None:
        c = self.c
        before = self._state(wid)
        ctx = features.load(c, wid)
        if arm is not None:
            arm_mock(c, self.submitter, ctx, arm)
        try:
            send(c, self.submitter, wid, v, proof, ctx.route, on_chain_refusal=True)
        except SubmitRefused as err:
            mined = err.receipt is not None and err.receipt.get("status") == "0x0"
            if err.receipt is not None:
                res.gas.setdefault("submitVerdict refused (reverted tx)", int(err.receipt["gasUsed"], 16))
            shown = err.reason if arm is None else f"{err.reason}; the proof binds 0x{arm.hex()}"
            self.check(res, f"{label}: refused", err.reason.startswith("ProofRejected"), shown)
            self.check(
                res,
                f"{label}: refused on chain (mined, status 0)",
                mined,
                str(err.receipt["transactionHash"]) if err.receipt else "not sent",
            )
            self.journal.append(
                {
                    "kind": "refused",
                    "id": wid,
                    "scenario": "D3",
                    "case": label,
                    "reason": err.reason,
                    "route": ctx.route,
                }
            )
        else:
            self.check(res, f"{label}: refused", False, "the gate ACCEPTED it")
        self.check(res, f"{label}: no state change", self._state(wid) == before)

    def d3(self) -> ScenarioResult:
        """Bad proofs for the D1 withdrawal are refused with no state change; the honest one passes."""
        res = ScenarioResult("D3")
        c = self.c
        (wid,) = self.stage("D1", res)
        ctx = features.load(c, wid)
        e = ctx.epoch
        clean = ctx.requests[Verdict.CLEAN]
        if ctx.mock_route:
            self.say(
                "D3: on route=mock, a valid proof is modelled by MockVerifier "
                "accepting exactly one claim digest"
            )
            tmpl_r, tmpl_e = struct.unpack("<2I", clean.file_bytes[-8:])
            rh_tampered = _tampered_request_hash(clean.tokens, tmpl_r, tmpl_e, len(clean.tokens) - 1)
            other_id_rh = codec.request_hash(ctx.chain_id, ctx.gate, wid + 1, ctx.features, Verdict.CLEAN)
            cases = [
                (
                    "tampered proof (its request has one padding token changed)",
                    Verdict.CLEAN,
                    claim_digest(e.model_id, e.config_hash, rh_tampered, e.policy),
                ),
                (
                    "wrong model (the claim names another modelId)",
                    Verdict.CLEAN,
                    claim_digest(
                        keccak256(b"sekisho.d3.another-model"), e.config_hash, clean.request_hash, e.policy
                    ),
                ),
                (
                    f"proof for another withdrawal (#{wid + 1})",
                    Verdict.CLEAN,
                    claim_digest(e.model_id, e.config_hash, other_id_rh, e.policy),
                ),
                (
                    "verdict swapped (a CLEAN proof sent as SUSPICIOUS)",
                    Verdict.SUSPICIOUS,
                    clean.claim_digest,
                ),
            ]
            for label, v, armed in cases:
                self._expect_refused(res, label, wid, v, b"", armed)
        else:
            pipe = self.pipeline()
            result = pipe.backend_for(ctx.route).prove(ctx, pipe.job_dir(wid))
            proof = result.wrapped_proof or Wrapper(self.cfg).wrap(
                ctx, result, pipe.job_dir(wid), c.program_vkey(e.verifier)
            )
            flipped = bytearray(proof)
            flipped[len(flipped) // 2] ^= 1
            other = Verdict.SUSPICIOUS if result.verdict == Verdict.CLEAN else Verdict.CLEAN
            self._expect_refused(
                res, "tampered proof (one byte flipped)", wid, result.verdict, bytes(flipped), None
            )
            self._expect_refused(res, f"verdict swapped (sent as {other.name})", wid, other, proof, None)
        o = self.pipeline().process(wid)
        self.check(res, "positive control: the honest verdict is accepted", o.state == "submitted", o.reason)
        self.check(res, "positive control: released", c.status_of(wid) == Status.RELEASED)
        return res

    # ------------------------------------------------------------------ D4

    def d4(self) -> ScenarioResult:
        """Prover offline: escalate after GRACE, finalize after LOCK."""
        res = ScenarioResult("D4")
        c = self.c
        (wid,) = self.stage("D1", res)
        w = c.withdrawal(wid)
        before = c.balance(w.token, w.recipient)
        o = self.pipeline(OfflineBackend()).process(wid)
        self.check(res, "no verdict: the prover is offline", o.state == "waiting", o.reason)
        keeper = Keeper(c, self.submitter, out=self.say, record=self.journal.append)
        self.check(
            res,
            "keeper does nothing within GRACE",
            keeper.tick() == [] and c.status_of(wid) == Status.PENDING,
        )
        c.chain.increase_time(c.grace + 1)
        acts = keeper.tick()
        for a in acts:
            res.gas.setdefault(f"{a['action']} (keeper)", int(a["gas_used"]))
        w = c.withdrawal(wid)
        locked = next((e for e in c.events(wid) if e["event"] == "Locked"), None)
        self.check(res, "keeper escalated after GRACE", [a["action"] for a in acts] == ["escalate"])
        self.check(
            res,
            "locked (timeout) until queuedAt + LOCK",
            w.status == Status.LOCKED
            and locked is not None
            and locked["reason"] == "timeout"
            and w.unlock_at == w.queued_at + c.lock,
            f"unlockAt {w.unlock_at}",
        )
        self.check(res, "keeper waits during the lock", keeper.tick() == [])
        c.chain.increase_time(w.unlock_at - c.chain.timestamp())
        acts = keeper.tick()
        for a in acts:
            res.gas.setdefault(f"{a['action']} (keeper)", int(a["gas_used"]))
        released = next((e for e in c.events(wid) if e["event"] == "Released"), None)
        self.check(res, "keeper finalized after LOCK", [a["action"] for a in acts] == ["finalize"])
        self.check(
            res, "released through the timelock", released is not None and released["path"] == "timelock"
        )
        self.check(res, "recipient paid", c.balance(w.token, w.recipient) == before + w.amount)
        return res

    # ------------------------------------------------------------------ driver

    def run(self, name: str) -> ScenarioResult:
        """Run one scenario by name."""
        fn = {"D1": self.d1, "D2": self.d2, "D3": self.d3, "D4": self.d4}[name]
        self.say(f"{name}: start ({route_label(self.route)})")
        res = fn()
        for k, v in res.gas.items():
            self.say(f"{name}: gas {k}: {v}")
        self.say(
            f"{name}: {'PASS' if res.ok else 'FAIL'} "
            f"({sum(ok for _, ok, _ in res.checks)}/{len(res.checks)} checks)"
        )
        return res

    def run_all(self, names: tuple[str, ...] = SCENARIOS) -> list[ScenarioResult]:
        """Each scenario from the same fresh state: evm_snapshot before, evm_revert after (Anvil)."""
        out = []
        for name in names:
            snap = self.c.chain.snapshot()
            try:
                out.append(self.run(name))
            finally:
                self.c.chain.revert(snap)
        return out
