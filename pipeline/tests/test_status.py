"""status.py: the journal and the HTTP JSON feed (SPEC § 3 and § 5). The feed on a real chain is in
test_e2e.py."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sekisho.chain import Reverted
from sekisho.status import Journal, render, serve


def test_journal_file_context_and_filters(tmp_path: Path) -> None:
    path = tmp_path / "j" / "journal.jsonl"
    j = Journal(path, keep=3, context={"gate": "0xg1", "chain_id": 31337})
    for i in range(5):
        j.append({"kind": "job", "id": i % 2})
    assert len(j.entries()) == 3
    assert all(e["gate"] == "0xg1" for e in j.entries())
    assert [e["id"] for e in j.entries(wid=1)] == [1]
    assert len(path.read_text().splitlines()) == 5
    other = Journal(path)  # a separate status process reads the file
    assert len(other.entries()) == 5
    assert other.entries(gate="0xg2") == []
    assert len(other.entries(gate="0xg1", limit=2)) == 2


class FakeSource:
    """Duck-typed StatusSource."""

    def __init__(self) -> None:
        self.c = SimpleNamespace(dep=SimpleNamespace(gate="0xg1"))
        self.journal = Journal(context={"gate": "0xg1"})
        self.journal.append({"kind": "job", "id": 1, "state": "submitted"})

    def snapshot(self) -> dict[str, Any]:
        return {"epoch": {"route": "mock"}, "withdrawals": self.withdrawals()}

    def withdrawals(self) -> list[dict[str, Any]]:
        return [self.withdrawal(1)]

    def withdrawal(self, wid: int, now: int | None = None, detail: bool = False) -> dict[str, Any]:
        if wid == 404:
            raise Reverted(b"", "UnknownWithdrawal(404)")
        if wid == 500:
            raise RuntimeError("boom")
        return {
            "id": wid,
            "detail": detail,
            "verified_by_proof": False,
            "label": "route=mock (not verified by proof)",
        }


def _get(port: int, path: str) -> tuple[int, Any, Any]:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=10) as r:
            return r.status, json.loads(r.read()), r.headers
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read()), err.headers


@pytest.fixture
def feed() -> Any:  # noqa: ANN401
    httpd, _ = serve(FakeSource(), 0)  # type: ignore[arg-type]
    yield httpd.server_port
    httpd.shutdown()


def test_feed_endpoints(feed: int) -> None:
    code, body, headers = _get(feed, "/health")
    assert code == 200 and body == {"ok": True}
    assert headers["Access-Control-Allow-Origin"] == "*"
    code, body, _ = _get(feed, "/status")
    assert code == 200 and body["withdrawals"][0]["verified_by_proof"] is False
    code, body, _ = _get(feed, "/withdrawals")
    assert code == 200 and body[0]["id"] == 1
    code, body, _ = _get(feed, "/withdrawals/7")
    assert code == 200 and body == {
        "id": 7,
        "detail": True,
        "verified_by_proof": False,
        "label": "route=mock (not verified by proof)",
    }
    code, body, _ = _get(feed, "/journal?limit=5")
    assert code == 200 and body[0]["state"] == "submitted"


def test_feed_errors(feed: int) -> None:
    assert _get(feed, "/nope")[0] == 404
    code, body, _ = _get(feed, "/withdrawals/404")
    assert code == 404 and "UnknownWithdrawal" in body["error"]
    code, body, _ = _get(feed, "/withdrawals/500")
    assert code == 500 and "boom" in body["error"]


def test_render_lines() -> None:
    lines: list[str] = []
    w = {
        "id": 3,
        "symbol": "WETH",
        "amount": "1",
        "recipient": "0xr",
        "status": "LOCKED",
        "verdict": "SUSPICIOUS",
        "label": "route=mock (not verified by proof)",
        "lock_reason": "suspicious",
        "timers": {"grace_left": 0, "unlock_left": 60},
    }
    render([w], lines.append)
    assert lines == [
        "#3 WETH 1 -> 0xr: LOCKED, unlock in 60 s (suspicious); verdict SUSPICIOUS; "
        "route=mock (not verified by proof)"
    ]
    render([], lines.append)
    assert lines[-1] == "no withdrawals"
