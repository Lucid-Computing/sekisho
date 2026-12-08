"""Watch Queued events and run each withdrawal through read, prove, verify, wrap, submit. SPEC § 3.

`Watcher` polls `eth_getLogs` for the gate's `Queued` events and yields new withdrawal ids. `Pipeline`
runs one job per id:

1. features.load: read the stored features, cross-check both candidate requests against the chain.
2. backend.prove: the model's verdict and its proof (or the labelled mock stand-in on Anvil).
3. If the proof is a FlashProve proof with no precomputed wrap: it has passed cp_verify (the backend
   checks), then wrap.Wrapper turns it into the bytes the gate's verifier takes.
4. submit.submit: send submitVerdict and wait for the receipt.

A job that cannot finish leaves the withdrawal Pending; after GRACE the keeper escalates it. A job that
hits an RPC error (a receipt timeout, a dropped connection) waits and is tried again; the loop keeps running.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from sekisho import features
from sekisho.chain import Contracts, Reverted, RpcError, Status
from sekisho.config import Config
from sekisho.features import CrossCheckError
from sekisho.keeper import Keeper
from sekisho.prove import (
    NOT_VERIFIED,
    Backend,
    ProofFailed,
    ProofResult,
    ProverUnavailable,
    VerifyError,
    make_backend,
)
from sekisho.status import Journal
from sekisho.submit import SubmitRefused, route_label, submit, verdict_label
from sekisho.wrap import WrapError, Wrapper


def journal_context(c: Contracts) -> dict[str, Any]:
    """Chain id and gate, added to every journal entry."""
    return {"chain_id": c.chain.chain_id, "gate": c.dep.gate}


class Watcher:
    """Polls the gate's Queued events from `from_block` on."""

    def __init__(self, c: Contracts, from_block: int = 0) -> None:
        self.c = c
        self.next_block = from_block

    def poll(self) -> list[int]:
        """New withdrawal ids since the last poll, in order."""
        head = self.c.chain.block_number()
        if head < self.next_block:
            return []
        evs = self.c.queued_events(self.next_block, head)
        self.next_block = head + 1
        return [int(e["id"]) for e in evs]


@dataclass
class JobOutcome:
    """The end of one job."""

    id: int
    state: str  # submitted | waiting | failed | refused | skipped
    reason: str = ""
    verdict: str | None = None
    route: str | None = None
    backend: str | None = None
    submission: dict[str, Any] | None = None
    verify: dict[str, Any] | None = None
    notes: list[str] = field(default_factory=list)

    def to_json(self) -> dict[str, Any]:
        """JSON form for the journal."""
        return {
            "kind": "job",
            "id": self.id,
            "state": self.state,
            "reason": self.reason,
            "verdict": self.verdict,
            "route": self.route,
            "backend": self.backend,
            "verified_by_proof": bool(self.submission and self.submission.get("verified_by_proof")),
            "submission": self.submission,
            "verify": self.verify,
            "notes": self.notes,
        }


class Pipeline:
    """Runs jobs. One per withdrawal id; a finished job is not run again."""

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
        self._backend = backend
        self._backends: dict[str, Backend] = {}
        self.journal = journal or Journal(cfg.journal, context=journal_context(c))
        self.out = out
        self.wrapper = Wrapper(cfg)
        self.key = cfg.key("submitter", c.chain.chain_id)
        self.done: set[int] = set()
        self.retry_seconds = 30.0  # a waiting job (prover offline) is tried again after this

    def backend_for(self, route: str) -> Backend:
        """The backend for a job on `route`. One given to the constructor, or named in the configuration,
        serves every job. `auto` chooses per route (cached by route): a council epoch can swap the verifier
        while `sekisho run` is up, for example from MockVerifier to ZkVmVerifier."""
        if self._backend is not None:
            return self._backend
        key = route if self.cfg.backend == "auto" else ""
        if key not in self._backends:
            self._backends[key] = make_backend(self.cfg, route, self.c.chain.chain_id)
        return self._backends[key]

    def job_dir(self, wid: int) -> Path:
        """Where a job's request, token and proof files go."""
        return self.cfg.work_dir / f"{self.c.chain.chain_id}-{self.c.dep.gate}" / f"w{wid}"

    def _say(self, msg: str, route: str | None) -> None:
        if route == "mock" and NOT_VERIFIED not in msg:
            msg = f"{msg} [route=mock, {NOT_VERIFIED}]"
        self.out(f"pipeline: {msg}")

    def _finish(self, o: JobOutcome) -> JobOutcome:
        self.journal.append(o.to_json())
        if o.state in ("submitted", "refused", "skipped"):
            self.done.add(o.id)
        return o

    def process(self, wid: int) -> JobOutcome:
        """Run one job for withdrawal `wid`. An RPC error leaves it waiting, to be tried again."""
        try:
            return self._process(wid)
        except (RpcError, httpx.HTTPError) as err:
            self._say(f"#{wid}: RPC error, will try again: {type(err).__name__}: {err}", None)
            return self._finish(JobOutcome(wid, "waiting", f"RPC error: {err}"))

    def _process(self, wid: int) -> JobOutcome:
        try:
            ctx = features.load(self.c, wid)
        except (CrossCheckError, Reverted) as err:
            self._say(f"#{wid}: cross-check failed, not proving: {err}", None)
            return self._finish(JobOutcome(wid, "failed", str(err)))
        route = ctx.route
        w = ctx.withdrawal
        if w.status != Status.PENDING:
            return self._finish(JobOutcome(wid, "skipped", f"status {w.status.name}", route=route))
        now = self.c.chain.timestamp()
        if now > w.queued_at + self.c.grace:
            self._say(f"#{wid}: GRACE has passed; left to the keeper", route)
            return self._finish(JobOutcome(wid, "skipped", "grace expired", route=route))
        self._say(
            f"#{wid}: features {ctx.features.to_json()} read from chain; requestOf matches codec.py "
            f"for CLEAN and FLAG ({route_label(route)})",
            route,
        )
        backend = self.backend_for(route)
        job_dir = self.job_dir(wid)
        try:
            result: ProofResult = backend.prove(ctx, job_dir)
        except ProverUnavailable as err:
            self._say(f"#{wid}: no proof: {err}", route)
            return self._finish(JobOutcome(wid, "waiting", str(err), route=route, backend=backend.name))
        except (ProofFailed, VerifyError) as err:
            self._say(f"#{wid}: job failed, slow path after GRACE: {err}", route)
            return self._finish(JobOutcome(wid, "failed", str(err), route=route, backend=backend.name))
        verify_json = result.verify.to_json() if result.verify else None
        if result.verify is not None:
            self._say(
                f"#{wid}: cp_verify YES in {result.verify.seconds:.1f} s ({result.verify.reason})", route
            )
        if result.mock and route != "mock":
            reason = "a mock verdict goes only to MockVerifier"
            return self._finish(JobOutcome(wid, "failed", reason, route=route, backend=backend.name))
        proof = b""
        if not result.mock and not ctx.mock_route:
            if result.wrapped_proof is not None:
                proof = result.wrapped_proof
            else:
                try:
                    vkey = self.c.program_vkey(ctx.epoch.verifier)
                    proof = self.wrapper.wrap(ctx, result, job_dir, vkey)
                except (WrapError, Reverted) as err:
                    self._say(f"#{wid}: wrap failed: {err}", route)
                    return self._finish(
                        JobOutcome(
                            wid, "failed", str(err), route=route, backend=backend.name, verify=verify_json
                        )
                    )
        self._say(f"#{wid}: verdict {verdict_label(result.verdict)} from {result.model_label}", route)
        try:
            sub = submit(self.c, self.key, ctx, result.verdict, proof)
        except SubmitRefused as err:
            self._say(f"#{wid}: submitVerdict refused: {err.reason}", route)
            return self._finish(
                JobOutcome(
                    wid,
                    "refused",
                    err.reason,
                    verdict=result.verdict.name,
                    route=route,
                    backend=backend.name,
                    verify=verify_json,
                )
            )
        self._say(
            f"#{wid}: submitVerdict {result.verdict.name} accepted in block {sub.block}, tx {sub.tx_hash}, "
            f"gas {sub.gas_used}: {sub.outcome()}; {route_label(route)}",
            route,
        )
        return self._finish(
            JobOutcome(
                wid,
                "submitted",
                verdict=result.verdict.name,
                route=route,
                backend=backend.name,
                submission=sub.to_json(),
                verify=verify_json,
                notes=result.notes,
            )
        )

    def pending_ids(self) -> list[int]:
        """Ids with status Pending that no job has finished."""
        return [
            i
            for i in range(1, self.c.withdrawal_count() + 1)
            if i not in self.done and self.c.status_of(i) == Status.PENDING
        ]

    def run(
        self,
        watcher: Watcher,
        keeper: Keeper | None = None,
        stop: threading.Event | None = None,
        once: bool = False,
    ) -> Iterator[JobOutcome]:
        """The loop: new Queued events, then a retry of waiting jobs, then the keeper. Yields outcomes."""
        stop = stop or threading.Event()
        retry: dict[int, float] = {}  # waiting job -> earliest retry (monotonic seconds)
        first = True
        while not stop.is_set():
            try:
                ids = set(watcher.poll())
                if first:
                    ids |= set(self.pending_ids())
                    first = False
            except (RpcError, httpx.HTTPError) as err:
                self._say(f"RPC error while polling, will try again: {type(err).__name__}: {err}", None)
                if once:
                    return
                stop.wait(self.cfg.poll_seconds)
                continue
            now = time.monotonic()
            ids |= {wid for wid, at in retry.items() if at <= now}
            for wid in sorted(ids):
                if wid in self.done:
                    retry.pop(wid, None)
                    continue
                o = self.process(wid)
                if o.state == "waiting":
                    retry[wid] = time.monotonic() + self.retry_seconds
                else:
                    retry.pop(wid, None)
                yield o
            if keeper is not None:
                for action in keeper.tick():
                    self.journal.append(action)
            if once:
                return
            stop.wait(self.cfg.poll_seconds)
