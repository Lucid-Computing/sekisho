"""Read a withdrawal's stored features from the chain and cross-check the request. SPEC § 3.

The pipeline never recomputes features. It reads the `Features` the gate stored at queue time (and the
copy in the `Queued` event), then builds both candidate requests with `sekisho.codec` and checks them
byte for byte against the gate's `requestOf` and `requestHashOf` before anything is proved. A mismatch
means the local codec is not the epoch's codec: the job stops.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sekisho import codec
from sekisho.chain import Contracts, Epoch, Withdrawal
from sekisho.claim import claim_digest
from sekisho.codec import Features, Verdict, keccak256

VERDICTS = (Verdict.CLEAN, Verdict.SUSPICIOUS)


class CrossCheckError(RuntimeError):
    """The chain and the local codec disagree, or the event and the stored features differ."""


@dataclass(frozen=True)
class Request:
    """One candidate request: the verdict token at P is CLEAN or FLAG."""

    verdict: Verdict
    tokens: tuple[int, ...]
    file_bytes: bytes  # FlashProve request file: T tokens, r, e as uint32 little-endian
    request_hash: bytes
    claim_digest: bytes


@dataclass(frozen=True)
class WithdrawalContext:
    """Everything the prover and the submitter need for one withdrawal, read from the chain."""

    chain_id: int
    gate: str
    withdrawal: Withdrawal
    epoch: Epoch
    route: str  # the epoch verifier's label: "mock", "sp1-groth16"
    requests: dict[Verdict, Request]
    queued_block: int | None

    @property
    def id(self) -> int:
        """Withdrawal id."""
        return self.withdrawal.id

    @property
    def features(self) -> Features:
        """Stored features."""
        return self.withdrawal.features

    @property
    def mock_route(self) -> bool:
        """True when the epoch's verifier is MockVerifier: nothing here is verified by proof."""
        return self.route == "mock"

    def summary(self) -> dict[str, Any]:
        """JSON-friendly summary."""
        return {
            "id": self.id,
            "features": self.features.to_json(),
            "config_epoch": self.epoch.index,
            "model_id": "0x" + self.epoch.model_id.hex(),
            "config_hash": "0x" + self.epoch.config_hash.hex(),
            "route": self.route,
            "request_hash": {v.name: "0x" + r.request_hash.hex() for v, r in self.requests.items()},
            "claim_digest": {v.name: "0x" + r.claim_digest.hex() for v, r in self.requests.items()},
        }


def queued_event(c: Contracts, wid: int) -> dict[str, Any] | None:
    """The `Queued` event of withdrawal `wid`, or None if the node has no log of it."""
    for ev in c.events(wid):
        if ev["event"] == "Queued":
            return ev
    return None


def load(c: Contracts, wid: int) -> WithdrawalContext:
    """Read withdrawal `wid` and cross-check both candidate requests against the chain.

    Raises CrossCheckError on any difference: event features vs stored features, the local template
    hash vs the epoch's, `requestOf` vs `codec.request_tokens`, `requestHashOf` vs `codec.request_hash`,
    or `claimDigestOf` vs the digest rebuilt from the epoch.
    """
    w = c.withdrawal(wid)
    stored = c.features_of(wid)
    if stored != w.features:
        raise CrossCheckError(f"withdrawal {wid}: featuresOf and getWithdrawal differ")
    ev = queued_event(c, wid)
    if ev is not None and ev["features"] != stored:
        raise CrossCheckError(f"withdrawal {wid}: Queued event features differ from the stored features")
    epoch = c.epoch(w.config_epoch)
    local_th = codec.template_hash()
    if epoch.template_hash != local_th:
        raise CrossCheckError(
            f"withdrawal {wid}: epoch {epoch.index} pins template 0x{epoch.template_hash.hex()}, "
            f"codec.py builds 0x{local_th.hex()}; the local codec is not this epoch's codec"
        )
    chain_id = c.chain.chain_id
    gate = c.dep.gate
    requests: dict[Verdict, Request] = {}
    for v in VERDICTS:
        tokens, _, _ = codec.request_tokens(chain_id, gate, wid, stored, v)
        onchain = c.request_of(wid, v)
        if onchain != list(tokens):
            diff = next((i for i, (a, b) in enumerate(zip(onchain, tokens, strict=False)) if a != b), None)
            raise CrossCheckError(
                f"withdrawal {wid}, {v.name}: requestOf differs from codec.py "
                f"(lengths {len(onchain)} and {len(tokens)}, first difference at {diff})"
            )
        file_bytes = codec.request_file_bytes(chain_id, gate, wid, stored, v)
        rh = codec.request_hash(chain_id, gate, wid, stored, v)
        if rh != keccak256(file_bytes) or c.request_hash_of(wid, v) != rh:
            raise CrossCheckError(f"withdrawal {wid}, {v.name}: requestHashOf differs from codec.py")
        digest = claim_digest(epoch.model_id, epoch.config_hash, rh, epoch.policy)
        if c.claim_digest_of(wid, v) != digest:
            raise CrossCheckError(
                f"withdrawal {wid}, {v.name}: claimDigestOf differs from the SPEC § 2.5 digest"
            )
        requests[v] = Request(v, tuple(tokens), file_bytes, rh, digest)
    return WithdrawalContext(
        chain_id=chain_id,
        gate=gate,
        withdrawal=w,
        epoch=epoch,
        route=c.verifier_route(epoch.verifier),
        requests=requests,
        queued_block=None if ev is None else int(ev["block"]),
    )
