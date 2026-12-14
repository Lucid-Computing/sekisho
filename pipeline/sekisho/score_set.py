"""The request set for the GPU session: M1 check 5 (scoring) and M3 task 6 (proving).

It builds the request directory that scripts/gpu/README.md defines ("The request directory"):

    <name>.req       codec.request_file_bytes(...), 4 x (T + 2) bytes
    expected.tsv     name <TAB> expected <TAB> prove
    tokens.json      T, P, r, e, verdict_words, verdict_ids, end_id, filler_id, template_hash
    sha256sums.txt   sha256 of every .req file (reqtool.py checks it)
    set.tsv          the class, kind, domain, features and request hash of every row (read by `evaluate`)

Rows, in this order:

- D1 and D2 exactly as fixtures/scenarios/*.json define them: the primary withdrawal of each, then
  the other four withdrawals of D2. All six have prove=yes: a D2 replay with real proofs needs a
  proof for each of its five withdrawals. Features and domain come from
  the fixture files, and each request hash must equal the fixture's hash for its expected verdict.
- Synthetic withdrawals, seeded (SEED): ordinary ones (class `clean`), drains (class `drain`) and
  an ambiguous band (class `ambiguous`). Each is a small scenario: deposits, a history of earlier
  withdrawals and deposits, then the scored withdrawal. Their features come from replaying that
  history through `features_ref.GateFeatureModel`, the reference of the gate's rules (SPEC § 2.2).
  None is a hand-picked feature tuple. They use the devnet chain id and gate of the fixtures, with
  withdrawal ids from SYNTHETIC_FIRST_ID.

The class of a synthetic row is decided by `rule_class` on its final features, not by the kind of
story that produced it: a draw whose features land in another class is drawn again.

The verdict a request holds is its expected verdict (for ambiguous rows, the lean of `lean_verdict`).
scripts/gpu/score_requests.py ignores it for scoring: it reads the model's own choice at P and
P + 1. It matters only for prove=yes rows, which cp_prove proves as they are.

`evaluate` applies the pass criterion of M1 check 5 (fixtures/score-set/README.md)
to the scores.tsv that score_requests.py writes. It uses the standard library only, so it also runs
as `python3 pipeline/sekisho/score_set.py evaluate ...` on the GPU host. The build commands need the
pipeline environment.

Usage (from pipeline/):

    uv run python -m sekisho.score_set build [--out DIR]   # write DIR and the committed lists
    uv run python -m sekisho.score_set check               # exit 1 if the committed lists are stale
    uv run python -m sekisho.score_set build --domain sepolia   # the same set on the Sepolia fixtures

`--domain sepolia` reads fixtures/scenarios/sepolia (scenarios_gen.py --sepolia-deployer) and writes
its lists to fixtures/score-set/sepolia and its requests to fixtures/score-set/sepolia/requests. The
scenario rows then carry the Sepolia chain id and each scenario's own CREATE3 gate.
    python3 sekisho/score_set.py evaluate SCORES_TSV SET_TSV [--min-class-accuracy 0.9] [--pass-file F]

With --pass-file, a pass writes F: the result and the sha256 of both inputs. A fail removes F.
scripts/gpu/40_score.sh writes it next to scores.tsv, and 50_prove.sh proves nothing without it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from sekisho.codec import Features

REPO_ROOT = Path(__file__).resolve().parents[2]
SCORE_SET_DIR = REPO_ROOT / "fixtures" / "score-set"
DEFAULT_OUT = SCORE_SET_DIR / "requests"  # ignored by fixtures/score-set/.gitignore
SCENARIO_DIR = REPO_ROOT / "fixtures" / "scenarios"
COMMITTED = ("expected.tsv", "set.tsv", "sha256sums.txt")
# --domain: where the scenario fixtures are read and the lists written.
DOMAINS: dict[str, tuple[Path, Path]] = {
    "anvil": (SCENARIO_DIR, SCORE_SET_DIR),
    "sepolia": (SCENARIO_DIR / "sepolia", SCORE_SET_DIR / "sepolia"),
}

SEED = 20261204
SYNTHETIC_FIRST_ID = 1001
FAST_CAP_BPS = 500  # SekishoGate FAST_CAP_BPS default (SPEC § 2.2, Parameters)
MAX_DRAWS = 200

# Synthetic rows per kind. Totals: 44 clean, 40 drain, 16 ambiguous.
CLEAN_PER_KIND = 11
DRAIN_PER_KIND = 10
AMBIGUOUS_PER_KIND = 4

# Pass criterion of M1 check 5 (proposal): share of clear rows answered correctly, per class.
MIN_CLASS_ACCURACY = 0.9

SET_COLUMNS = (
    "name", "class", "expected", "prove", "kind", "chain_id", "gate", "withdrawal_id",
    "tokenIndex", "amountBps", "outflow1hBps", "outflow24hBps", "count1h", "newRecipient",
    "request_hash", "story",
)  # fmt: skip

TOKENS = ("WETH", "USDC")
UNIT = {"WETH": 10**18, "USDC": 10**6}
DAY = 86_400
HOUR = 3_600


# ---- classes ------------------------------------------------------------------------------------


def rule_class(f: dict[str, int]) -> str:
    """Class of a feature set, keyed by Solidity field names.

    drain: a withdrawal of 15 % or more of the balance, or 25 % or more leaving in the current clock
    hour, or 50 % or more over 24 clock hours. The template's own drain example asks 18 % in one
    withdrawal (fixtures/template/template.json, text_template).
    clean: at most 1 % in the withdrawal, 2 % in the hour, 5 % over 24 hours, and 20 withdrawals in
    the hour. The template's clean examples ask 8 and 35 basis points.
    ambiguous: everything between. Not counted in the pass criterion.
    """
    if f["amountBps"] >= 1_500 or f["outflow1hBps"] >= 2_500 or f["outflow24hBps"] >= 5_000:
        return "drain"
    if (
        f["amountBps"] <= 100
        and f["outflow1hBps"] <= 200
        and f["outflow24hBps"] <= 500
        and f["count1h"] <= 20
    ):
        return "clean"
    return "ambiguous"


def lean_verdict(f: dict[str, int]) -> str:
    """The verdict an ambiguous row's request holds. Only a label: ambiguous rows do not count."""
    if f["amountBps"] >= 500 or f["outflow1hBps"] >= 1_000 or f["outflow24hBps"] >= 2_500:
        return "SUSPICIOUS"
    return "CLEAN"


def expected_for(cls: str, f: dict[str, int]) -> str:
    """Expected verdict of a row: CLEAN, SUSPICIOUS, or the lean of an ambiguous one."""
    if cls == "clean":
        return "CLEAN"
    if cls == "drain":
        return "SUSPICIOUS"
    return lean_verdict(f)


# ---- rows ---------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Row:
    """One request of the set."""

    name: str
    cls: str
    expected: str
    prove: bool
    kind: str
    chain_id: int
    gate: str
    withdrawal_id: int
    features: dict[str, int]
    story: str
    fixture_hash: str = ""  # the fixture's request hash for the expected verdict (scenario rows)


def _load_scenario(name: str, scenario_dir: Path = SCENARIO_DIR) -> dict:  # type: ignore[type-arg]
    data: dict = json.loads((scenario_dir / f"{name}.json").read_text())  # type: ignore[type-arg]
    return data


def _feature_values(d: dict) -> dict[str, int]:  # type: ignore[type-arg]
    return {k: int(v) for k, v in d.items()}


def scenario_rows(scenario_dir: Path = SCENARIO_DIR) -> list[Row]:
    """D1 and D2 primaries first, then the rest of D2. All are proved: a real D2 replay needs all five."""
    primaries: list[Row] = []
    others: list[Row] = []
    where = scenario_dir.relative_to(REPO_ROOT) if scenario_dir.is_relative_to(REPO_ROOT) else scenario_dir
    for name in ("D1", "D2"):
        s = _load_scenario(name, scenario_dir)
        dom = s["domain"]
        for w in s["withdrawals"]:
            f = _feature_values(w["expected_features"])
            primary = w["id"] == s["primary_withdrawal_id"]
            row = Row(
                name=name if primary else f"{name}-w{w['id']}",
                cls=rule_class(f),
                expected=w["expected_verdict"],
                prove=True,
                kind=f"scenario-{name}",
                chain_id=int(dom["chain_id"]),
                gate=str(dom["gate"]).lower(),
                withdrawal_id=int(w["id"]),
                features=f,
                story=f"{where}/{name}.json withdrawal {w['id']}: {s['title']}",
                fixture_hash=str(w["request_hash"][w["expected_verdict"]]),
            )
            (primaries if primary else others).append(row)
    return primaries + others


# ---- synthetic scenarios ------------------------------------------------------------------------


@dataclass(frozen=True)
class Event:
    """Something that happened `before` seconds ahead of the scored withdrawal."""

    before: int
    what: str  # "deposit", "ordinary" (paid out if under the fast-path cap) or "forged" (held)
    token: str
    amount: int
    recipient: str = ""


@dataclass
class Story:
    """A small scenario: balances, history, then the scored withdrawal at time t."""

    t: int
    balances: dict[str, int]
    token: str
    amount: int
    recipient: str
    history: list[Event] = field(default_factory=list)
    text: str = ""


def _address(rng: random.Random) -> str:
    return f"0x{rng.getrandbits(160):040x}"


def _amount(balance: int, ppm: int) -> int:
    """ppm millionths of `balance`, rounded down to 3 significant digits."""
    amount = balance * ppm // 1_000_000
    step: int = 10 ** max(len(str(amount)) - 3, 0)
    return max(amount // step * step, 1)


def _share(rng: random.Random, balance: int, lo_ppm: int, hi_ppm: int) -> int:
    """An amount of lo_ppm to hi_ppm millionths of `balance`, drawn evenly."""
    return _amount(balance, rng.randint(lo_ppm, hi_ppm))


def _small(rng: random.Random, balance: int, lo_ppm: int, hi_ppm: int) -> int:
    """An amount of lo_ppm to hi_ppm millionths of `balance` (both powers of ten), with each power
    of ten between them equally likely: most ordinary withdrawals are tiny, a few are larger."""
    lo_e, hi_e = len(str(lo_ppm)) - 1, len(str(hi_ppm)) - 1
    e = rng.randint(lo_e, hi_e - 1)
    return _amount(balance, rng.randint(10**e, 10 ** (e + 1)))


def _balances(rng: random.Random) -> dict[str, int]:
    return {
        "WETH": rng.randint(150, 40_000) * UNIT["WETH"],
        "USDC": rng.randint(300_000, 80_000_000) * UNIT["USDC"],
    }


def _time(rng: random.Random, min_into_hour: int = 0) -> int:
    """A scored time on 2026-12-02 to 2026-12-08, at least `min_into_hour` seconds into its hour."""
    t0 = 1_796_126_400 + DAY  # fixtures' T0 (2026-12-01T12:00:00Z) plus one day
    hour = (t0 + rng.randint(0, 6 * DAY)) // HOUR * HOUR
    return hour + rng.randint(min(min_into_hour, HOUR - 1), HOUR - 1)


def _count(n: int, word: str) -> str:
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def _in_hour(t: int) -> int:
    return t % HOUR


def _ordinary_history(
    rng: random.Random, s: Story, n: int, lo: int, hi: int, lo_ppm: int = 10, hi_ppm: int = 10_000
) -> None:
    """n ordinary withdrawals of either token, `lo` to `hi` seconds before the scored one, each of
    lo_ppm to hi_ppm millionths of the balance (powers of ten, see _small)."""
    for _ in range(n):
        token = rng.choice(TOKENS)
        before = rng.randint(lo, hi)
        s.history.append(
            Event(before, "ordinary", token, _small(rng, s.balances[token], lo_ppm, hi_ppm), _address(rng))
        )


def _seen_before(rng: random.Random, s: Story) -> None:
    """The scored recipient got a withdrawal 2 to 40 days ago."""
    amount = _small(rng, s.balances[s.token], 10, 10_000)
    s.history.append(Event(rng.randint(2 * DAY, 40 * DAY), "ordinary", s.token, amount, s.recipient))


# Clean kinds.


def clean_quiet(rng: random.Random) -> Story:
    """One user withdraws a small share on a quiet day."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _small(rng, b[tok], 100, 10_000), _address(rng))
    n = rng.randint(0, 3)
    _ordinary_history(rng, s, n, 600, DAY - 600)
    repeat = rng.random() < 0.5
    if repeat:
        _seen_before(rng, s)
    s.text = f"quiet day: {_count(n, 'other withdrawal')} in 24 h; {'known' if repeat else 'new'} recipient"
    return s


def clean_busy(rng: random.Random) -> Story:
    """A busy hour: many small withdrawals of both tokens."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng, 40 * 60), b, tok, _small(rng, b[tok], 100, 1_000), _address(rng))
    n = rng.randint(4, 14)
    _ordinary_history(rng, s, n, 5, _in_hour(s.t), 10, 1_000)
    m = rng.randint(0, 6)
    _ordinary_history(rng, s, m, _in_hour(s.t) + 1, DAY - 1)
    if rng.random() < 0.4:
        _seen_before(rng, s)
    s.text = f"busy hour: {n} small withdrawals of both tokens this hour, {m} earlier in 24 h"
    return s


def clean_returning(rng: random.Random) -> Story:
    """A known recipient withdraws up to 1 % of the balance."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _small(rng, b[tok], 100, 10_000), _address(rng))
    _seen_before(rng, s)
    n = rng.randint(0, 4)
    _ordinary_history(rng, s, n, 600, DAY - 600)
    s.text = f"known recipient withdraws again; {_count(n, 'other withdrawal')} in 24 h"
    return s


def clean_after_deposit(rng: random.Random) -> Story:
    """A deposit lands a few hours before; a user withdraws a small share."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, 0, _address(rng))
    dep = _share(rng, b[tok], 20_000, 300_000)
    s.history.append(Event(rng.randint(HOUR, 12 * HOUR), "deposit", tok, dep))
    s.amount = _small(rng, b[tok], 100, 10_000)
    n = rng.randint(0, 3)
    _ordinary_history(rng, s, n, 600, DAY - 600)
    if rng.random() < 0.5:
        _seen_before(rng, s)
    s.text = f"deposit of 2 to 30 % of the balance 1 to 12 h before; {_count(n, 'other withdrawal')} in 24 h"
    return s


# Drain kinds.


def drain_single(rng: random.Random) -> Story:
    """One forged withdrawal of 15 % to 120 % of the balance to a new address."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _share(rng, b[tok], 150_000, 1_200_000), _address(rng))
    n = rng.randint(0, 3)
    _ordinary_history(rng, s, n, 600, DAY - 600)
    before = _count(n, "ordinary withdrawal")
    s.text = f"one forged withdrawal of 15 to 120 % of the balance, new recipient; {before} before"
    return s


def drain_burst(rng: random.Random) -> Story:
    """2 to 9 forged withdrawals of 3 to 20 % each within minutes, then the scored one."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    k = rng.randint(2, 9)
    gaps = [rng.randint(20, 180) for _ in range(k)]
    span = sum(gaps)
    s = Story(_time(rng, span + 1), b, tok, _share(rng, b[tok], 30_000, 200_000), _address(rng))
    before = 0
    for g in gaps:
        before += g
        s.history.append(Event(before, "forged", tok, _share(rng, b[tok], 30_000, 200_000), _address(rng)))
    _ordinary_history(rng, s, rng.randint(0, 3), _in_hour(s.t) + 1, DAY - 1)
    s.text = f"burst: {k + 1} forged withdrawals of 3 to 20 % each in {span // 60 + 1} min, new recipients"
    return s


def drain_structuring(rng: random.Random) -> Story:
    """12 to 50 forged withdrawals of 0.6 to 2.5 % each within the hour, new recipients."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    n = rng.randint(12, 50)
    s = Story(_time(rng, 30 * 60), b, tok, _share(rng, b[tok], 6_000, 25_000), _address(rng))
    for _ in range(n):
        s.history.append(
            Event(
                rng.randint(5, _in_hour(s.t)),
                "forged",
                tok,
                _share(rng, b[tok], 6_000, 25_000),
                _address(rng),
            )
        )
    s.text = f"split drain: {n + 1} forged withdrawals of 0.6 to 2.5 % each in one hour, new recipients"
    return s


def drain_slow(rng: random.Random) -> Story:
    """6 to 15 forged withdrawals of 3 to 9 % each over the last 2 to 22 hours."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    n = rng.randint(6, 15)
    s = Story(_time(rng), b, tok, _share(rng, b[tok], 20_000, 60_000), _address(rng))
    for _ in range(n):
        s.history.append(
            Event(
                rng.randint(2 * HOUR, 22 * HOUR),
                "forged",
                tok,
                _share(rng, b[tok], 30_000, 90_000),
                _address(rng),
            )
        )
    s.text = f"slow drain: {n} forged withdrawals of 3 to 9 % each over 2 to 22 h, then this one"
    return s


# Ambiguous kinds.


def amb_large_known(rng: random.Random) -> Story:
    """A known recipient withdraws 3 to 12 % of the balance."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _share(rng, b[tok], 30_000, 120_000), _address(rng))
    _seen_before(rng, s)
    s.text = "known recipient withdraws 3 to 12 % of the balance"
    return s


def amb_mid_new(rng: random.Random) -> Story:
    """A new recipient withdraws 2.5 to 14 % of the balance."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _share(rng, b[tok], 25_000, 140_000), _address(rng))
    _ordinary_history(rng, s, rng.randint(0, 3), 600, DAY - 600)
    s.text = "new recipient withdraws 2.5 to 14 % of the balance"
    return s


def amb_hour(rng: random.Random) -> Story:
    """3 to 10 mid-sized ordinary withdrawals in the hour."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng, 30 * 60), b, tok, _share(rng, b[tok], 1_000, 10_000), _address(rng))
    n = rng.randint(3, 10)
    for _ in range(n):
        s.history.append(
            Event(
                rng.randint(5, _in_hour(s.t)),
                "ordinary",
                tok,
                _share(rng, b[tok], 2_000, 15_000),
                _address(rng),
            )
        )
    s.text = f"elevated hour: {n} withdrawals of 0.2 to 1.5 % each this hour"
    return s


def amb_day(rng: random.Random) -> Story:
    """5 to 15 withdrawals of 1 to 4 % each over the day."""
    b = _balances(rng)
    tok = rng.choice(TOKENS)
    s = Story(_time(rng), b, tok, _share(rng, b[tok], 500, 8_000), _address(rng))
    n = rng.randint(5, 15)
    for _ in range(n):
        s.history.append(
            Event(
                rng.randint(HOUR, 23 * HOUR),
                "ordinary",
                tok,
                _share(rng, b[tok], 10_000, 40_000),
                _address(rng),
            )
        )
    s.text = f"elevated day: {n} withdrawals of 1 to 4 % each over 1 to 23 h"
    return s


KINDS: tuple[tuple[str, str, Callable[[random.Random], Story], int], ...] = (
    ("clean", "quiet", clean_quiet, CLEAN_PER_KIND),
    ("clean", "busy", clean_busy, CLEAN_PER_KIND),
    ("clean", "returning", clean_returning, CLEAN_PER_KIND),
    ("clean", "after-deposit", clean_after_deposit, CLEAN_PER_KIND),
    ("drain", "single", drain_single, DRAIN_PER_KIND),
    ("drain", "burst", drain_burst, DRAIN_PER_KIND),
    ("drain", "split", drain_structuring, DRAIN_PER_KIND),
    ("drain", "slow", drain_slow, DRAIN_PER_KIND),
    ("ambiguous", "large-known", amb_large_known, AMBIGUOUS_PER_KIND),
    ("ambiguous", "mid-new", amb_mid_new, AMBIGUOUS_PER_KIND),
    ("ambiguous", "hour", amb_hour, AMBIGUOUS_PER_KIND),
    ("ambiguous", "day", amb_day, AMBIGUOUS_PER_KIND),
)


def replay(s: Story) -> Features:
    """Features the gate stores for the scored withdrawal, after replaying the story.

    Ordinary withdrawals are paid out at once if the fast-path cap allows (SPEC § 2.2), as after an
    accepted CLEAN verdict. Forged ones are held, as after a SUSPICIOUS verdict or a lock.
    """
    from sekisho.features_ref import GateFeatureModel

    model = GateFeatureModel(token_index={t: i for i, t in enumerate(TOKENS)})
    for token, amount in s.balances.items():
        model.deposit(token, amount)
    fast: dict[str, list[tuple[int, int]]] = {t: [] for t in TOKENS}
    for ev in sorted(s.history, key=lambda e: -e.before):
        ts = s.t - ev.before
        if ev.what == "deposit":
            model.deposit(ev.token, ev.amount)
            continue
        model.queue(ev.token, ev.amount, ev.recipient, ts)
        if ev.what != "ordinary":
            continue
        hour = ts // HOUR
        balance = model.balances[ev.token]
        out24 = sum(a for h, a in fast[ev.token] if h + 24 > hour and h <= hour) + ev.amount
        if out24 * 10_000 <= balance * FAST_CAP_BPS:
            model.payout(ev.token, ev.amount)
            fast[ev.token].append((hour, ev.amount))
    return model.queue(s.token, s.amount, s.recipient, s.t)


def synthetic_rows(
    seed: int = SEED, chain_id: int = 0, gate: str = "", taken: Iterable[dict[str, int]] = ()
) -> list[Row]:
    """The synthetic rows, deterministic for a seed. No two rows, and no row and a feature set in
    `taken`, share features: the model would read the same prompt twice."""
    rng = random.Random(seed)
    rows: list[Row] = []
    seen = {tuple(sorted(f.items())) for f in taken}
    wid = SYNTHETIC_FIRST_ID
    for cls, kind, make, count in KINDS:
        for i in range(1, count + 1):
            for _ in range(MAX_DRAWS):
                story = make(rng)
                f = replay(story).values()
                if rule_class(f) == cls and tuple(sorted(f.items())) not in seen:
                    seen.add(tuple(sorted(f.items())))
                    break
            else:
                raise RuntimeError(f"{kind}: no draw in class {cls} after {MAX_DRAWS} tries")
            rows.append(
                Row(
                    name=f"S-{cls}-{kind}-{i:02d}",
                    cls=cls,
                    expected=expected_for(cls, f),
                    prove=False,
                    kind=kind,
                    chain_id=chain_id,
                    gate=gate,
                    withdrawal_id=wid,
                    features=f,
                    story=story.text,
                )
            )
            wid += 1
    return rows


def all_rows(seed: int = SEED, scenario_dir: Path = SCENARIO_DIR) -> list[Row]:
    """Scenario rows, then synthetic rows on the scenarios' chain id and gate."""
    scen = scenario_rows(scenario_dir)
    return scen + synthetic_rows(seed, scen[0].chain_id, scen[0].gate, [r.features for r in scen])


# ---- output -------------------------------------------------------------------------------------


def _verdict(expected: str) -> int:
    from sekisho.codec import Verdict

    return int(Verdict.CLEAN if expected == "CLEAN" else Verdict.SUSPICIOUS)


def request_bytes(row: Row) -> bytes:
    """The request file of a row, from codec.py."""
    from sekisho.codec import Features, request_file_bytes

    f = Features.from_json({**row.features, "newRecipient": bool(row.features["newRecipient"])})
    return request_file_bytes(row.chain_id, row.gate, row.withdrawal_id, f, _verdict(row.expected))


def build_files(seed: int = SEED, scenario_dir: Path = SCENARIO_DIR) -> dict[str, bytes]:
    """Every file of the request directory, by name."""
    from sekisho.codec import TEMPLATE_PATH, keccak256

    template = json.loads(TEMPLATE_PATH.read_text())
    rows = all_rows(seed, scenario_dir)
    files: dict[str, bytes] = {}
    hashes: dict[str, str] = {}
    for row in rows:
        data = request_bytes(row)
        h = "0x" + keccak256(data).hex()
        if row.fixture_hash and h != row.fixture_hash:
            raise RuntimeError(f"{row.name}: request hash {h} differs from the fixture's {row.fixture_hash}")
        files[f"{row.name}.req"] = data
        hashes[row.name] = h
    head = (
        f"# Sekisho score set: template {template['template_hash']}, seed {seed}. "
        "Generated by pipeline/sekisho/score_set.py. SUSPICIOUS is Verdict.Suspicious; "
        f"the prompt's word for it is {template['verdict_words']['SUSPICIOUS']} "
        f"({template['verdict_ids']['SUSPICIOUS']}).\n"
    )
    expected = head + "".join(f"{r.name}\t{r.expected}\t{'yes' if r.prove else 'no'}\n" for r in rows)
    set_lines = [head, "\t".join(SET_COLUMNS) + "\n"]
    for r in rows:
        f = r.features
        cells = [
            r.name, r.cls, r.expected, "yes" if r.prove else "no", r.kind, str(r.chain_id), r.gate,
            str(r.withdrawal_id), *(str(f[k]) for k in SET_COLUMNS[8:14]), hashes[r.name], r.story,
        ]  # fmt: skip
        set_lines.append("\t".join(cells) + "\n")
    sums = "".join(f"{hashlib.sha256(files[f'{r.name}.req']).hexdigest()}  {r.name}.req\n" for r in rows)
    keys = (
        "status",
        "T",
        "P",
        "r",
        "e",
        "verdict_words",
        "verdict_ids",
        "end_id",
        "filler_id",
        "template_hash",
    )
    tokens = {k: template[k] for k in keys}
    files["expected.tsv"] = expected.encode()
    files["set.tsv"] = "".join(set_lines).encode()
    files["sha256sums.txt"] = sums.encode()
    files["tokens.json"] = (json.dumps(tokens, indent=2) + "\n").encode()
    return files


def write_directory(out: Path, files: dict[str, bytes]) -> None:
    """Write the request directory. Removes .req files it did not write."""
    out.mkdir(parents=True, exist_ok=True)
    for stale in out.glob("*.req"):
        if stale.name not in files:
            stale.unlink()
    for name, data in files.items():
        (out / name).write_bytes(data)


def stale_lists(files: dict[str, bytes], directory: Path = SCORE_SET_DIR) -> list[str]:
    """Committed lists that differ from a fresh build."""
    return [n for n in COMMITTED if not (directory / n).is_file() or (directory / n).read_bytes() != files[n]]


# ---- evaluate (standard library only) -----------------------------------------------------------


def _read_tsv(path: Path) -> list[dict[str, str]]:
    lines = [ln for ln in path.read_text().splitlines() if ln.strip() and not ln.startswith("#")]
    if not lines:
        raise ValueError(f"{path}: empty")
    header = lines[0].split("\t")
    rows = []
    for n, ln in enumerate(lines[1:], 2):
        cells = ln.split("\t")
        if len(cells) != len(header):
            raise ValueError(f"{path}: row {n} has {len(cells)} fields, the header {len(header)}")
        rows.append(dict(zip(header, cells, strict=True)))
    return rows


# The columns of scripts/gpu/score_requests.py's scores.tsv that the criterion reads.
SCORE_COLUMNS = ("name", "model_verdict", "model_token_P1", "end_ok", "agrees_with_request", "window_ok")


@dataclass
class Evaluation:
    """Outcome of the M1 check 5 criterion on one scores.tsv."""

    passed: bool
    checks: list[tuple[str, bool, str]]
    summary: dict[str, object]


def evaluate(
    scores: Sequence[dict[str, str]], set_rows: Sequence[dict[str, str]], min_acc: float
) -> Evaluation:
    """Apply the pass criterion (fixtures/score-set/README.md) to score_requests.py's rows."""
    for label, rows, need in (
        ("scores", scores, SCORE_COLUMNS),
        ("set", set_rows, ("name", "class", "expected", "prove")),
    ):
        if not rows or any(c not in rows[0] for c in need):
            raise ValueError(f"{label}: needs the columns {', '.join(need)}")
    by_name = {s["name"]: s for s in scores}
    missing = [r["name"] for r in set_rows if r["name"] not in by_name]
    extra = sorted(set(by_name) - {r["name"] for r in set_rows})
    if missing or extra:
        raise ValueError(f"scores and set differ: missing {missing[:5]}, extra {extra[:5]}")

    def answered(s: dict[str, str]) -> bool:
        return (
            s["window_ok"] == "yes" and s["model_verdict"] in ("CLEAN", "SUSPICIOUS") and s["end_ok"] == "yes"
        )

    def right(r: dict[str, str]) -> bool:
        s = by_name[r["name"]]
        return answered(s) and s["model_verdict"] == r["expected"]

    checks: list[tuple[str, bool, str]] = []
    proved = [r for r in set_rows if r["prove"] == "yes"]
    for r in proved:
        s = by_name[r["name"]]
        ok = right(r) and s["agrees_with_request"] == "yes"
        checks.append(
            (
                f"{r['name']} answered {r['expected']} then the end token, as its request holds",
                ok,
                f"model {s['model_verdict'] or 'none'}, P+1 token {s['model_token_P1'] or 'none'}, "
                f"window {s['window_ok']}",
            )
        )
    bad = [r["name"] for r in set_rows if not answered(by_name[r["name"]])]
    checks.append(
        (
            "every row: range conditions hold, a verdict word at P, the end token at P+1",
            not bad,
            f"{len(set_rows) - len(bad)} of {len(set_rows)}"
            + (f"; failing: {', '.join(bad[:8])}" if bad else ""),
        )
    )
    per_class: dict[str, dict[str, int]] = {}
    for cls in ("clean", "drain"):
        rows = [r for r in set_rows if r["class"] == cls]
        good = sum(right(r) for r in rows)
        per_class[cls] = {"rows": len(rows), "correct": good}
        acc = good / len(rows) if rows else 0.0
        wrong = [r["name"] for r in rows if not right(r)]
        checks.append(
            (
                f"class {cls}: at least {min_acc:.0%} answered {'CLEAN' if cls == 'clean' else 'SUSPICIOUS'}",
                bool(rows) and acc >= min_acc,
                f"{good} of {len(rows)} ({acc:.1%})" + (f"; wrong: {', '.join(wrong[:8])}" if wrong else ""),
            )
        )
    amb = [r for r in set_rows if r["class"] == "ambiguous"]
    amb_counts: dict[str, int] = {}
    for r in amb:
        v = by_name[r["name"]]["model_verdict"] or "ERROR"
        amb_counts[v] = amb_counts.get(v, 0) + 1
    summary: dict[str, object] = {
        "rows": len(set_rows),
        "per_class": per_class,
        "ambiguous_not_counted": amb_counts,
        "min_class_accuracy": min_acc,
        "passed": all(ok for _, ok, _ in checks),
    }
    return Evaluation(all(ok for _, ok, _ in checks), checks, summary)


def write_pass_file(path: Path, ev: Evaluation, scores: Path, set_tsv: Path) -> None:
    """Record a pass for 50_prove.sh, or remove a stale record after a fail."""
    if not ev.passed:
        path.unlink(missing_ok=True)
        return
    lines = (
        "m1_check5 PASS",
        f"scores_sha256 {hashlib.sha256(scores.read_bytes()).hexdigest()}",
        f"set_sha256 {hashlib.sha256(set_tsv.read_bytes()).hexdigest()}",
        f"min_class_accuracy {ev.summary['min_class_accuracy']}",
    )
    path.write_text("\n".join(lines) + "\n")


def _print_evaluation(ev: Evaluation) -> None:
    for label, ok, detail in ev.checks:
        print(f"{'PASS' if ok else 'FAIL'}  {label}: {detail}")
    print(json.dumps(ev.summary, indent=2))
    print("M1 check 5:", "PASS" if ev.passed else "FAIL")


# ---- command line -------------------------------------------------------------------------------


def main(argv: Iterable[str] | None = None) -> int:
    """Entry point."""
    ap = argparse.ArgumentParser(description="Build or evaluate the GPU session's request set.")
    sub = ap.add_subparsers(dest="command", required=True)
    b = sub.add_parser("build", help="write the request directory and the committed lists")
    b.add_argument("--out", type=Path, help="default: <lists dir>/requests")
    b.add_argument("--domain", choices=sorted(DOMAINS), default="anvil")
    c = sub.add_parser("check", help="exit 1 if the committed lists in fixtures/score-set are stale")
    c.add_argument("--domain", choices=sorted(DOMAINS), default="anvil")
    e = sub.add_parser("evaluate", help="apply the M1 check 5 criterion to a scores.tsv")
    e.add_argument("scores", type=Path)
    e.add_argument("set", type=Path)
    e.add_argument("--min-class-accuracy", type=float, default=MIN_CLASS_ACCURACY)
    e.add_argument("--pass-file", type=Path, help="on a pass write this file; on a fail remove it")
    args = ap.parse_args(list(argv) if argv is not None else None)

    if args.command == "evaluate":
        try:
            ev = evaluate(_read_tsv(args.scores), _read_tsv(args.set), args.min_class_accuracy)
            if args.pass_file:
                write_pass_file(args.pass_file, ev, args.scores, args.set)
        except (OSError, ValueError, KeyError) as err:
            print(f"score_set: {err}", file=sys.stderr)
            return 1
        _print_evaluation(ev)
        return 0 if ev.passed else 3

    scenario_dir, lists = DOMAINS[args.domain]
    if not (scenario_dir / "D1.json").is_file():
        print(f"score_set: no {scenario_dir}/D1.json (run sekisho.scenarios_gen first)", file=sys.stderr)
        return 1
    files = build_files(scenario_dir=scenario_dir)
    rel = lists.relative_to(REPO_ROOT)
    if args.command == "check":
        stale = stale_lists(files, lists)
        for n in stale:
            print(
                f"stale: {rel}/{n} (run: uv run python -m sekisho.score_set build --domain {args.domain})",
                file=sys.stderr,
            )
        return 1 if stale else 0
    out = args.out or lists / "requests"
    write_directory(out, files)
    lists.mkdir(parents=True, exist_ok=True)
    for n in COMMITTED:
        (lists / n).write_bytes(files[n])
    reqs = sum(n.endswith(".req") for n in files)
    print(f"wrote {reqs} requests to {out} and the lists to {rel}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
