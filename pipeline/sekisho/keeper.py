"""The keeper: moves stuck withdrawals along. SPEC § 2.2 (state machine), ARCHITECTURE D4.

`escalate(id)` locks a Pending withdrawal once GRACE has passed with no verdict (reason `timeout`,
until `queuedAt + LOCK`). `finalize(id)` releases a Locked withdrawal at or after `unlockAt`. Both are
open to anyone; the keeper does them by default. Each call is simulated first, so a race with another
caller costs no failed transaction.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx

from sekisho.chain import Contracts, Reverted, RpcError, Status, receipt_events


class Keeper:
    """Escalates Pending withdrawals after GRACE and finalizes Locked ones after unlockAt."""

    def __init__(
        self,
        c: Contracts,
        key: str,
        finalize: bool = True,
        out: Callable[[str], None] = print,
        record: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.c = c
        self.key = key
        self.finalize = finalize
        self.out = out
        self.record = record
        self._done: set[int] = set()  # Released or Cancelled: nothing left to do

    def _act(self, action: str, wid: int) -> dict[str, Any] | None:
        fn = self.c.escalate if action == "escalate" else self.c.finalize
        try:
            rcpt = fn(self.key, wid)
        except Reverted as err:
            self.out(f"keeper: {action}({wid}) not sent: {err.reason}")
            return None
        except (RpcError, httpx.HTTPError) as err:
            self.out(f"keeper: {action}({wid}) RPC error, will try again: {type(err).__name__}: {err}")
            return None
        evs = receipt_events(rcpt)
        entry = {
            "kind": "keeper",
            "action": action,
            "id": wid,
            "tx": rcpt["transactionHash"],
            "block": int(rcpt["blockNumber"], 16),
            "gas_used": int(rcpt["gasUsed"], 16),
            "events": [{k: v for k, v in e.items() if k != "features"} for e in evs],
        }
        detail = ", ".join(
            f"{e['event']} {e.get('reason') or e.get('path') or ''}".strip()
            for e in evs
            if e["event"] in ("Locked", "Released")
        )
        self.out(f"keeper: {action}({wid}) tx {entry['tx']} gas {entry['gas_used']}: {detail}")
        if self.record:
            self.record(entry)
        return entry

    def tick(self) -> list[dict[str, Any]]:
        """One pass over all withdrawals. Returns the actions taken. An RPC error ends the pass early; the
        next pass tries again."""
        actions: list[dict[str, Any]] = []
        try:
            self._tick(actions)
        except (RpcError, httpx.HTTPError) as err:
            self.out(f"keeper: RPC error, will try again: {type(err).__name__}: {err}")
        return actions

    def _tick(self, actions: list[dict[str, Any]]) -> None:
        now = self.c.chain.timestamp()
        grace = self.c.grace
        for wid in range(1, self.c.withdrawal_count() + 1):
            if wid in self._done:
                continue
            w = self.c.withdrawal(wid)
            if w.status in (Status.RELEASED, Status.CANCELLED):
                self._done.add(wid)
                continue
            entry = None
            if w.status == Status.PENDING and now > w.queued_at + grace:
                entry = self._act("escalate", wid)
            elif w.status == Status.LOCKED and self.finalize and now >= w.unlock_at:
                entry = self._act("finalize", wid)
            if entry:
                actions.append(entry)
