"""The GPU session's request set: deterministic, D1 and D2 as the fixtures say, accepted by
scripts/gpu/reqtool.py, readable by scripts/gpu/score_requests.py, and judged by `evaluate`."""

from __future__ import annotations

import collections
import importlib.util
import json
import re
import struct
import subprocess
import sys
import types
from collections.abc import Callable
from pathlib import Path

import pytest

from sekisho import score_set
from sekisho.codec import FEATURE_WIDTHS, keccak256, load_template
from sekisho.score_set import Row

GPU = score_set.REPO_ROOT / "scripts" / "gpu"
NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")  # cp_prove -in names, as reqtool.py checks


@pytest.fixture(scope="module")
def files() -> dict[str, bytes]:
    return score_set.build_files()


@pytest.fixture(scope="module")
def rows() -> list[Row]:
    return score_set.all_rows()


@pytest.fixture
def request_dir(tmp_path: Path, files: dict[str, bytes]) -> Path:
    out = tmp_path / "requests"
    score_set.write_directory(out, files)
    return out


def test_build_is_deterministic(files: dict[str, bytes]) -> None:
    assert score_set.build_files() == files
    other = score_set.synthetic_rows(score_set.SEED + 1)
    assert [r.features for r in other] != [r.features for r in score_set.synthetic_rows()]


def test_committed_lists_are_current(files: dict[str, bytes]) -> None:
    stale = score_set.stale_lists(files)
    assert not stale, f"stale {stale}: run `uv run python -m sekisho.score_set build`"


def test_d1_and_d2_are_the_fixtures_and_the_only_rows_to_prove(  # D2's earlier rows included
    rows: list[Row], files: dict[str, bytes]
) -> None:
    t = load_template()
    assert [r.name for r in rows if r.prove] == ["D1", "D2", "D2-w1", "D2-w2", "D2-w3", "D2-w4"]
    for name in ("D1", "D2"):
        fixture = json.loads((score_set.SCENARIO_DIR / f"{name}.json").read_text())
        primary = next(w for w in fixture["withdrawals"] if w["id"] == fixture["primary_withdrawal_id"])
        row = next(r for r in rows if r.name == name)
        assert row.expected == primary["expected_verdict"]
        assert row.withdrawal_id == primary["id"]
        assert row.chain_id == fixture["domain"]["chain_id"]
        assert row.gate == fixture["domain"]["gate"]
        assert row.features == {k: int(v) for k, v in primary["expected_features"].items()}
        data = files[f"{name}.req"]
        assert "0x" + keccak256(data).hex() == primary["request_hash"][primary["expected_verdict"]]
        verdict_id = t.clean_id if row.expected == "CLEAN" else t.suspicious_id
        assert struct.unpack_from("<I", data, 4 * t.P)[0] == verdict_id
    d2 = json.loads((score_set.SCENARIO_DIR / "D2.json").read_text())
    others = [r for r in rows if r.kind == "scenario-D2" and r.name != "D2"]
    assert [r.withdrawal_id for r in others] == [w["id"] for w in d2["withdrawals"][:-1]]
    assert all(r.expected == "SUSPICIOUS" for r in others)


def test_classes_follow_the_rule(rows: list[Row]) -> None:
    counts = collections.Counter(r.cls for r in rows)
    assert counts == {"clean": 45, "drain": 45, "ambiguous": 16}
    for r in rows:
        assert score_set.rule_class(r.features) == r.cls, r.name
        assert r.expected == score_set.expected_for(r.cls, r.features), r.name
    assert len({r.name for r in rows}) == len(rows)
    assert all(NAME.match(r.name) for r in rows)


def test_synthetic_features_are_gate_states(rows: list[Row]) -> None:
    """Replayed features hold the gate's own relations, within the codec's widths."""
    synthetic = [r for r in rows if r.name.startswith("S-")]
    assert len(synthetic) == 100
    assert len({r.withdrawal_id for r in synthetic}) == 100
    assert min(r.withdrawal_id for r in synthetic) == score_set.SYNTHETIC_FIRST_ID
    for r in synthetic:
        f = r.features
        assert r.chain_id == 31337 and r.gate == rows[0].gate
        assert all(0 <= f[k] < 10**w for k, w in FEATURE_WIDTHS.items()), r.name
        assert f["amountBps"] <= f["outflow1hBps"] <= f["outflow24hBps"], r.name
        assert f["count1h"] >= 1, r.name
    # both tokens and both recipient kinds appear in each clear class
    for cls in ("clean", "drain"):
        mine = [r for r in synthetic if r.cls == cls]
        assert {r.features["tokenIndex"] for r in mine} == {0, 1}
    assert {r.features["newRecipient"] for r in synthetic if r.cls == "clean"} == {0, 1}


def _reqtool(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(GPU / "reqtool.py"), *args], capture_output=True, text=True, check=False
    )


def test_reqtool_check_passes(request_dir: Path) -> None:
    done = _reqtool("check", str(request_dir))
    assert done.returncode == 0, done.stderr
    assert "ok: 106 requests" in done.stdout and "6 to prove" in done.stdout


def test_reqtool_check_refuses_a_changed_request(request_dir: Path) -> None:
    path = request_dir / "S-clean-quiet-01.req"
    data = bytearray(path.read_bytes())
    data[4 * 700] ^= 1  # one domain separator token, still a valid id
    path.write_bytes(bytes(data))
    done = _reqtool("check", str(request_dir))
    assert done.returncode == 1 and "sha256" in done.stderr


# ---- score_requests.py with a stand-in model, then evaluate --------------------------------------


def _load_scorer() -> types.ModuleType:
    spec = importlib.util.spec_from_file_location("score_requests", GPU / "score_requests.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class StubModel:
    """Answers like integer_model's extend(): the greedy choice after each fed token."""

    def __init__(
        self,
        answer: Callable[[list[int]], tuple[int, int]],
        fault: Callable[[list[int]], bool] = lambda tokens: False,
        error: type[Exception] = Exception,
    ) -> None:
        self.answer = answer
        self.fault = fault
        self.error = error
        self.t = load_template()
        self.fed: list[list[int]] = []

    def new_sequence(self) -> object:
        return object()

    def free(self, seq: object) -> None:
        pass

    def extend(self, seq: object, tokens: list[int]) -> list[int]:
        self.fed.append(list(tokens))
        if self.fault(tokens):
            raise self.error("range condition")
        choices = [0] * len(tokens)
        verdict, after = self.answer(tokens)
        choices[self.t.r] = verdict
        if len(tokens) > self.t.P:
            choices[self.t.P] = after
        return choices


def _run(
    tmp_path: Path,
    request_dir: Path,
    wrong: set[str],
    no_end: frozenset[str] = frozenset(),
    fault: Callable[[list[int]], bool] = lambda tokens: False,
) -> tuple[int, score_set.Evaluation]:
    """Score with a stub that answers each row's expected verdict, except rows in `wrong`.
    `fault(window)` makes the stub raise RangeConditionFailed on that window."""
    t = load_template()
    by_prompt: dict[tuple[int, ...], str] = {}
    expected = dict(
        line.split("\t")[:2] for line in (request_dir / "expected.tsv").read_text().splitlines()[1:]
    )
    for name in expected:
        words = struct.unpack(f"<{t.T + 2}I", (request_dir / f"{name}.req").read_bytes())
        by_prompt.setdefault(tuple(words[: t.P]), name)
    assert len(by_prompt) == len(expected), "two rows share a prompt"

    def answer(tokens: list[int]) -> tuple[int, int]:
        name = by_prompt[tuple(tokens[: t.P])]
        say = expected[name]
        if name in wrong:
            say = "CLEAN" if say == "SUSPICIOUS" else "SUSPICIOUS"
        return (t.clean_id if say == "CLEAN" else t.suspicious_id), (0 if name in no_end else t.end_id)

    scorer = _load_scorer()
    stub_lib = types.SimpleNamespace(RangeConditionFailed=type("RangeConditionFailed", (Exception,), {}))
    out = tmp_path / "scores"
    status = scorer.score_set(
        StubModel(answer, fault, stub_lib.RangeConditionFailed), stub_lib, request_dir, out
    )
    ev = score_set.evaluate(
        score_set._read_tsv(out / "scores.tsv"),
        score_set._read_tsv(request_dir / "set.tsv"),
        score_set.MIN_CLASS_ACCURACY,
    )
    return status, ev


def test_all_answers_right_passes(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    status, ev = _run(tmp_path, request_dir, set())
    assert status == 0 and ev.passed
    assert ev.summary["per_class"] == {
        "clean": {"rows": 45, "correct": 45},
        "drain": {"rows": 45, "correct": 45},
    }


def test_d2_answered_clean_fails(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    status, ev = _run(tmp_path, request_dir, {"D2"})
    assert status == 3 and not ev.passed
    assert [ok for label, ok, _ in ev.checks if label.startswith("D2 ")] == [False]


def test_ambiguous_rows_do_not_count(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    amb = {
        line.split("\t")[0]
        for line in (request_dir / "set.tsv").read_text().splitlines()
        if "\tambiguous\t" in line
    }
    assert len(amb) == 16
    status, ev = _run(tmp_path, request_dir, amb)
    assert status == 0 and ev.passed


def test_class_accuracy_threshold(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    four = {f"S-clean-quiet-{i:02d}" for i in range(1, 5)}  # 41 of 45 = 91.1 %
    assert _run(tmp_path / "a", request_dir, four)[1].passed
    five = four | {"S-clean-quiet-05"}  # 40 of 45 = 88.9 %
    status, ev = _run(tmp_path / "b", request_dir, five)
    assert status == 0 and not ev.passed  # the rows to prove are right; the class is not


def test_missing_end_token_fails(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    status, ev = _run(tmp_path, request_dir, set(), frozenset({"S-ambiguous-day-01"}))
    assert status == 0 and not ev.passed


def test_evaluate_runs_without_the_pipeline_environment(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """On the GPU host: plain python3, no pycryptodome, run as a file."""
    _run(tmp_path, request_dir, set())
    done = subprocess.run(
        [
            sys.executable,
            "-S",
            "-I",
            str(score_set.REPO_ROOT / "pipeline" / "sekisho" / "score_set.py"),
            "evaluate",
            str(tmp_path / "scores" / "scores.tsv"),
            str(request_dir / "set.tsv"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    assert "M1 check 5: PASS" in done.stdout


# ---- the window that is range-checked, and the pass file -----------------------------------------


def _scores(tmp_path: Path) -> dict[str, dict[str, str]]:
    return {r["name"]: r for r in score_set._read_tsv(tmp_path / "scores" / "scores.tsv")}


def _held(request_dir: Path, name: str) -> list[int]:
    t = load_template()
    return list(struct.unpack(f"<{t.T + 2}I", (request_dir / f"{name}.req").read_bytes())[: t.T])


def test_disagreeing_row_is_checked_on_its_own_full_window(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The model answers CLEAN where the request holds FLAG: the request with CLEAN at P is fed
    over all T tokens, and a range fault there fails criterion 2."""
    t = load_template()
    name = "S-drain-single-01"
    held = _held(request_dir, name)
    own = [*held[: t.P], t.clean_id, *held[t.P + 1 :]]

    status, ev = _run(tmp_path / "a", request_dir, {name})
    assert status == 0 and ev.passed  # one miss in 45 drains
    row = _scores(tmp_path / "a")[name]
    assert (row["window_request"], row["window_ok"], row["model_verdict"]) == ("model", "yes", "CLEAN")

    status, ev = _run(tmp_path / "b", request_dir, {name}, fault=lambda w: w == own)
    row = _scores(tmp_path / "b")[name]
    assert (row["window_request"], row["window_ok"], row["model_verdict"]) == ("model", "no", "CLEAN")
    assert status == 0 and not ev.passed
    assert [ok for label, ok, _ in ev.checks if label.startswith("every row")] == [False]


def test_fault_on_the_held_window_only_does_not_count(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """The held request faults, the model disagrees, and its own request holds: the row passes."""
    name = "S-ambiguous-day-01"
    held = _held(request_dir, name)
    status, ev = _run(tmp_path, request_dir, {name}, fault=lambda w: w == held)
    row = _scores(tmp_path)[name]
    assert (row["window_request"], row["window_ok"]) == ("model", "yes")
    assert row["error"].startswith("held request only")
    assert status == 0 and ev.passed


def test_fault_on_an_agreeing_window_fails(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    held = _held(request_dir, "S-clean-quiet-01")
    status, ev = _run(tmp_path, request_dir, set(), fault=lambda w: w == held)
    row = _scores(tmp_path)["S-clean-quiet-01"]
    assert (row["window_request"], row["window_ok"], row["model_verdict"]) == ("held", "no", "CLEAN")
    assert status == 0 and not ev.passed


def test_pass_file_written_on_pass_and_removed_on_fail(
    tmp_path: Path, request_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    import hashlib

    _run(tmp_path / "a", request_dir, set())
    scores = tmp_path / "a" / "scores" / "scores.tsv"
    set_tsv = request_dir / "set.tsv"
    marker = tmp_path / "m1-check5.pass"
    assert score_set.main(["evaluate", str(scores), str(set_tsv), "--pass-file", str(marker)]) == 0
    lines = marker.read_text().splitlines()
    assert lines[0] == "m1_check5 PASS"
    assert f"scores_sha256 {hashlib.sha256(scores.read_bytes()).hexdigest()}" in lines
    assert f"set_sha256 {hashlib.sha256(set_tsv.read_bytes()).hexdigest()}" in lines

    _run(tmp_path / "b", request_dir, {"D2"})
    failing = tmp_path / "b" / "scores" / "scores.tsv"
    assert score_set.main(["evaluate", str(failing), str(set_tsv), "--pass-file", str(marker)]) == 3
    assert not marker.exists()


def test_sepolia_domain_builds_on_its_own_fixtures(tmp_path: Path) -> None:
    """--domain sepolia: the scenario rows carry chain 11155111 and each scenario's own gate."""
    from sekisho.scenarios_gen import sepolia_outputs

    deployer = "0x2222222222222222222222222222222222222222"
    for path, content in sepolia_outputs(deployer).items():
        (tmp_path / path.name).write_text(content)
    rows = score_set.scenario_rows(tmp_path)
    gates = {r.name: r.gate for r in rows}
    assert {r.chain_id for r in rows} == {11_155_111}
    assert gates["D1"] != gates["D2"] == gates["D2-w1"]
    files = score_set.build_files(scenario_dir=tmp_path)  # checks every hash against the fixtures
    anvil = score_set.build_files()
    assert files["D1.req"] != anvil["D1.req"]
    assert files["tokens.json"] == anvil["tokens.json"]
