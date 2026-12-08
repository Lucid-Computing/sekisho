"""Pure Python reference of the gate's feature rules (SPEC § 2.2), for fixtures and tests.

This is not the pipeline's source of features: the pipeline reads stored features from the chain
(SPEC § 3). It exists to compute the expected features of the scripted scenarios, so a fixture
can be checked against the gate.

Rules mirrored here:

- bridgeBalance is the bridge's ERC-20 balance of the token at queue time.
- bps(v) = min(v * 10_000 // bridgeBalance, 99_999), or 99_999 if bridgeBalance == 0.
- Outflow uses 24 buckets per token at index hourId % 24, hourId = timestamp // 3600. A bucket whose
  stored hourId differs from the expected one reads as zero and is overwritten on write.
  outflow1hBps reads the current hour's bucket after adding this withdrawal; outflow24hBps sums the
  buckets with bucket.hourId + 24 > currentHourId.
- count1h is one global (hourId, count) bucket across all tokens, this withdrawal included, clamped
  to 9_999.
- newRecipient is true on the first withdrawal to the recipient.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from sekisho.codec import Features

BPS_MAX = 99_999
COUNT_MAX = 9_999
BUCKETS = 24


def bps(value: int, balance: int) -> int:
    """Basis points of `value` over `balance`, clamped to the 5-digit field."""
    if balance == 0:
        return BPS_MAX
    return min(value * 10_000 // balance, BPS_MAX)


@dataclass
class _Ring:
    hour_ids: list[int] = field(default_factory=lambda: [0] * BUCKETS)
    amounts: list[int] = field(default_factory=lambda: [0] * BUCKETS)
    written: list[bool] = field(default_factory=lambda: [False] * BUCKETS)

    def add(self, hour_id: int, amount: int) -> None:
        i = hour_id % BUCKETS
        if not self.written[i] or self.hour_ids[i] != hour_id:
            self.hour_ids[i] = hour_id
            self.amounts[i] = 0
            self.written[i] = True
        self.amounts[i] += amount

    def current(self, hour_id: int) -> int:
        i = hour_id % BUCKETS
        return self.amounts[i] if self.written[i] and self.hour_ids[i] == hour_id else 0

    def window(self, hour_id: int) -> int:
        return sum(
            a
            for h, a, w in zip(self.hour_ids, self.amounts, self.written, strict=True)
            if w and h + BUCKETS > hour_id and h <= hour_id
        )


@dataclass
class GateFeatureModel:
    """Tracks the state the gate's `queue` reads, and computes Features."""

    token_index: dict[str, int]
    balances: dict[str, int] = field(default_factory=dict)
    outflow: dict[str, _Ring] = field(default_factory=dict)
    count_hour: int = -1
    count: int = 0
    seen: set[str] = field(default_factory=set)

    def deposit(self, token: str, amount: int) -> None:
        """Bridge balance grows by `amount`."""
        self.balances[token] = self.balances.get(token, 0) + amount

    def payout(self, token: str, amount: int) -> None:
        """Bridge balance shrinks by `amount` (a release)."""
        if self.balances.get(token, 0) < amount:
            raise ValueError("bridge lacks balance")
        self.balances[token] -= amount

    def queue(self, token: str, amount: int, recipient: str, timestamp: int) -> Features:
        """Features the gate stores for a withdrawal queued at `timestamp`."""
        hour_id = timestamp // 3600
        balance = self.balances.get(token, 0)
        ring = self.outflow.setdefault(token, _Ring())
        ring.add(hour_id, amount)
        if self.count_hour != hour_id:
            self.count_hour = hour_id
            self.count = 0
        self.count += 1
        rec = recipient.lower()
        new_recipient = rec not in self.seen
        self.seen.add(rec)
        return Features(
            token_index=self.token_index[token],
            amount_bps=bps(amount, balance),
            outflow_1h_bps=bps(ring.current(hour_id), balance),
            outflow_24h_bps=bps(ring.window(hour_id), balance),
            count_1h=min(self.count, COUNT_MAX),
            new_recipient=new_recipient,
        )
