"""Send submitVerdict and wait for the receipt. SPEC § 2.2 and § 3.

The gate computes the claim digest itself; the proof is the authority, not the sender. On the mock
route (MockVerifier, Anvil only) there is no proof: the pipeline arms MockVerifier with the gate's own
digest for the verdict the stand-in gave, then submits. Every result on that route says route=mock and
"not verified by proof".
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from sekisho.chain import Contracts, Reverted, Status, receipt_events
from sekisho.codec import Verdict
from sekisho.config import ANVIL_CHAIN_ID
from sekisho.features import WithdrawalContext

NOT_VERIFIED = "not verified by proof"
PROMPT_WORD = {Verdict.CLEAN: "CLEAN", Verdict.SUSPICIOUS: "FLAG"}
# The only route whose verifier checks a proof (SPEC § 2.6). The app uses the same rule
# (app/src/lib/format.ts).
PROOF_ROUTES = frozenset({"sp1-groth16"})


def route_label(route: str) -> str:
    """How the UI and the logs name a route. Only a proof-checking route is shown as verified by proof."""
    if route in PROOF_ROUTES:
        return f"route={route} (verified by proof)"
    return f"route={route or 'unknown'} ({NOT_VERIFIED})"


def verdict_label(v: Verdict) -> str:
    """`SUSPICIOUS (prompt word FLAG)` style label."""
    return f"{v.name} (prompt word {PROMPT_WORD[v]})" if v in PROMPT_WORD else v.name


class SubmitRefused(RuntimeError):
    """The gate refused the submission. State is unchanged; `receipt` is set if it was sent anyway."""

    def __init__(self, wid: int, reason: str, receipt: dict[str, Any] | None) -> None:
        super().__init__(f"withdrawal {wid}: refused: {reason}")
        self.wid = wid
        self.reason = reason
        self.receipt = receipt


@dataclass
class Submission:
    """An accepted verdict."""

    id: int
    verdict: Verdict
    route: str
    tx_hash: str
    block: int
    gas_used: int
    status_after: Status
    events: list[dict[str, Any]] = field(default_factory=list)
    arm_tx: str | None = None

    @property
    def mock(self) -> bool:
        """True on the mock route."""
        return self.route == "mock"

    def outcome(self) -> str:
        """What the gate did: released (fast), locked (reason) and so on."""
        parts = []
        for ev in self.events:
            if ev["event"] == "Released":
                parts.append(f"released ({ev['path']})")
            elif ev["event"] == "Locked":
                parts.append(f"locked until {ev['unlock_at']} ({ev['reason']})")
        return ", ".join(parts) or self.status_after.name.lower()

    def to_json(self) -> dict[str, Any]:
        """JSON form for the journal and the status feed."""
        return {
            "id": self.id,
            "verdict": self.verdict.name,
            "prompt_word": PROMPT_WORD.get(self.verdict),
            "route": self.route,
            "verified_by_proof": self.route in PROOF_ROUTES,
            "label": route_label(self.route),
            "tx": self.tx_hash,
            "block": self.block,
            "gas_used": self.gas_used,
            "status_after": self.status_after.name,
            "outcome": self.outcome(),
            "arm_tx": self.arm_tx,
        }


def send(
    c: Contracts, key: str, wid: int, v: Verdict, proof: bytes, route: str, on_chain_refusal: bool = False
) -> Submission:
    """submitVerdict(id, v, proof) as is. Raises SubmitRefused with the decoded reason."""
    try:
        rcpt = c.submit_verdict(key, wid, v, proof, on_chain_refusal=on_chain_refusal)
    except Reverted as err:
        raise SubmitRefused(wid, err.reason, err.receipt) from err
    return Submission(
        id=wid,
        verdict=v,
        route=route,
        tx_hash=rcpt["transactionHash"],
        block=int(rcpt["blockNumber"], 16),
        gas_used=int(rcpt["gasUsed"], 16),
        status_after=c.status_of(wid),
        events=receipt_events(rcpt),
    )


def arm_mock(c: Contracts, key: str, ctx: WithdrawalContext, digest: bytes) -> str:
    """Set MockVerifier's expected digest (Anvil only). Returns the transaction hash."""
    if ctx.chain_id != ANVIL_CHAIN_ID or not ctx.mock_route:
        raise SubmitRefused(ctx.id, f"MockVerifier can be armed on Anvil only (chain {ctx.chain_id})", None)
    return str(c.arm_mock_verifier(key, ctx.epoch.verifier, digest)["transactionHash"])


def submit(c: Contracts, key: str, ctx: WithdrawalContext, v: Verdict, proof: bytes) -> Submission:
    """Submit the model's verdict `v` for `ctx`.

    On the mock route, first arms MockVerifier with the gate's claim digest for (id, v): a stand-in for
    "a valid proof of exactly this claim". On any other route, sends `proof` as is.
    """
    arm_tx = None
    if ctx.mock_route:
        arm_tx = arm_mock(c, key, ctx, ctx.requests[v].claim_digest)
    elif not proof:
        raise SubmitRefused(ctx.id, f"no proof bytes for route {ctx.route}", None)
    sub = send(c, key, ctx.id, v, proof, ctx.route)
    sub.arm_tx = arm_tx
    return sub
