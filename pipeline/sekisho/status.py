"""Status: the pipeline journal and a small HTTP JSON feed for the web app. SPEC § 3 and § 5.

The feed reads the chain (withdrawals, features, events, receipts for gas) and the pipeline's journal
(jobs, refusals, keeper actions). It serves JSON with CORS open, for the app's Monitor and Inspector:

    GET /health                 {"ok": true}
    GET /status                 deployment, route, timers and every withdrawal
    GET /withdrawals            the withdrawal list only
    GET /withdrawals/<id>       one withdrawal with request hashes, claim digests, events, journal
    GET /journal?limit=N        the last N journal entries

Labels follow AGENTS.md: a verdict accepted through MockVerifier carries `verified_by_proof: false`
and the label "route=mock (not verified by proof)".
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from sekisho.chain import Contracts, Reverted, Status
from sekisho.codec import Verdict
from sekisho.submit import PROMPT_WORD, PROOF_ROUTES, route_label


class Journal:
    """Append-only JSON lines record of pipeline events, also kept in memory. Thread safe.

    `context` (for example chain id and gate) is added to every entry, so a status feed can ignore
    entries from another deployment that wrote to the same file.
    """

    def __init__(
        self, path: Path | None = None, keep: int = 2000, context: dict[str, Any] | None = None
    ) -> None:
        self.path = path
        self.keep = keep
        self.context = dict(context or {})
        self._lock = threading.Lock()
        self._entries: list[dict[str, Any]] = []
        if path is not None:
            path.parent.mkdir(parents=True, exist_ok=True)

    def append(self, entry: dict[str, Any]) -> None:
        """Record one entry (a timestamp is added)."""
        e = {"time": round(time.time(), 3), **self.context, **entry}
        with self._lock:
            self._entries.append(e)
            del self._entries[: -self.keep]
            if self.path is not None:
                with self.path.open("a") as f:
                    f.write(json.dumps(e, default=str) + "\n")

    def entries(
        self, wid: int | None = None, limit: int = 200, gate: str | None = None
    ) -> list[dict[str, Any]]:
        """Recent entries in memory, or the file's if memory is empty (a separate status process).

        With `gate`, entries recorded for another gate are left out.
        """
        with self._lock:
            items = list(self._entries)
        if not items and self.path is not None and self.path.is_file():
            lines = self.path.read_text().splitlines()[-self.keep :]
            items = [json.loads(x) for x in lines if x.strip()]
        if gate is not None:
            items = [e for e in items if e.get("gate", gate) == gate]
        if wid is not None:
            items = [e for e in items if e.get("id") == wid]
        return items[-limit:]


def _jsonable(x: Any) -> Any:  # noqa: ANN401
    if isinstance(x, bytes):
        return "0x" + x.hex()
    if hasattr(x, "to_json"):
        return x.to_json()
    if isinstance(x, dict):
        return {k: _jsonable(v) for k, v in x.items()}
    if isinstance(x, list | tuple):
        return [_jsonable(v) for v in x]
    return x


class StatusSource:
    """Builds the feed's JSON from the chain and the journal."""

    def __init__(self, c: Contracts, journal: Journal | None = None, backend: str = "") -> None:
        self.c = c
        self.journal = journal or Journal()
        self.backend = backend
        self._gas: dict[str, int] = {}

    def _gas_of(self, tx: str) -> int | None:
        if tx not in self._gas:
            rcpt = self.c.chain.receipt(tx)
            if rcpt is None:
                return None
            self._gas[tx] = int(rcpt["gasUsed"], 16)
        return self._gas[tx]

    def withdrawal(self, wid: int, now: int | None = None, detail: bool = False) -> dict[str, Any]:
        """One withdrawal as JSON."""
        c = self.c
        w = c.withdrawal(wid)
        now = c.chain.timestamp() if now is None else now
        grace_end = w.queued_at + c.grace
        events = [{k: _jsonable(v) for k, v in e.items()} for e in c.events(wid)]
        for e in events:
            e["gas_used"] = self._gas_of(str(e["tx"]))
        verdict_ev = next((e for e in events if e["event"] == "Verdict"), None)
        epoch = c.epoch(w.config_epoch)
        route = verdict_ev["route"] if verdict_ev else c.verifier_route(epoch.verifier)
        accepted = verdict_ev is not None
        gas = {str(e["event"]).lower(): e["gas_used"] for e in events}
        out: dict[str, Any] = {
            "id": wid,
            "token": w.token,
            "symbol": c.dep.token_symbol(w.token),
            "amount": str(w.amount),
            "recipient": w.recipient,
            "config_epoch": w.config_epoch,
            "status": w.status.name,
            "verdict": w.verdict.name,
            "prompt_word": PROMPT_WORD.get(w.verdict),
            "features": w.features.to_json(),
            "route": route,
            "verified_by_proof": accepted and route in PROOF_ROUTES,
            "label": route_label(route) if accepted else f"no verdict yet; {route_label(route)}",
            "timers": {
                "now": now,
                "queued_at": w.queued_at,
                "grace_ends_at": grace_end,
                "grace_left": max(0, grace_end - now) if w.status == Status.PENDING else 0,
                "unlock_at": w.unlock_at,
                "unlock_left": max(0, w.unlock_at - now) if w.status == Status.LOCKED else 0,
            },
            "gas": gas,
            "lock_reason": next((e["reason"] for e in events if e["event"] == "Locked"), None),
            "release_path": next((e["path"] for e in events if e["event"] == "Released"), None),
        }
        jobs = self.journal.entries(wid, limit=50, gate=c.dep.gate)
        out["pipeline"] = jobs[-1] if jobs else None
        if detail:
            out["events"] = events
            out["journal"] = jobs
            out["model_id"] = "0x" + epoch.model_id.hex()
            out["config_hash"] = "0x" + epoch.config_hash.hex()
            out["policy"] = epoch.policy
            out["verifier"] = epoch.verifier
            out["codec"] = epoch.codec
            out["request_hash"] = {}
            out["claim_digest"] = {}
            for v in (Verdict.CLEAN, Verdict.SUSPICIOUS):
                out["request_hash"][v.name] = "0x" + c.request_hash_of(wid, v).hex()
                out["claim_digest"][v.name] = "0x" + c.claim_digest_of(wid, v).hex()
        return out

    def withdrawals(self) -> list[dict[str, Any]]:
        """All withdrawals, newest first."""
        now = self.c.chain.timestamp()
        return [self.withdrawal(i, now) for i in range(self.c.withdrawal_count(), 0, -1)]

    def snapshot(self) -> dict[str, Any]:
        """The /status document."""
        c = self.c
        epoch_index = c.current_epoch()
        epoch = c.epoch(epoch_index)
        route = c.verifier_route(epoch.verifier)
        return {
            "chain_id": c.chain.chain_id,
            "block": c.chain.block_number(),
            "now": c.chain.timestamp(),
            "deployment": {
                k: getattr(c.dep, k)
                for k in ("gate", "bridge", "config", "codec", "verifier", "weth", "usdc")
            },
            "params": {"grace": c.grace, "lock": c.lock, "fast_cap_bps": c.fast_cap_bps()},
            "epoch": {
                "index": epoch_index,
                "model_id": "0x" + epoch.model_id.hex(),
                "config_hash": "0x" + epoch.config_hash.hex(),
                "verifier": epoch.verifier,
                "route": route,
                "label": route_label(route),
            },
            "backend": self.backend,
            "withdrawals": self.withdrawals(),
        }


def make_handler(source: StatusSource) -> type[BaseHTTPRequestHandler]:
    """A request handler bound to `source`."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: ANN401
            return

        def _send(self, code: int, body: Any) -> None:  # noqa: ANN401
            data = json.dumps(body, default=str, indent=1).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
            self.end_headers()

        def do_GET(self) -> None:
            url = urlparse(self.path)
            parts = [p for p in url.path.split("/") if p]
            try:
                if parts == ["health"]:
                    self._send(200, {"ok": True})
                elif parts == ["status"] or not parts:
                    self._send(200, source.snapshot())
                elif parts == ["withdrawals"]:
                    self._send(200, source.withdrawals())
                elif len(parts) == 2 and parts[0] == "withdrawals" and parts[1].isdigit():
                    self._send(200, source.withdrawal(int(parts[1]), detail=True))
                elif parts == ["journal"]:
                    limit = int(parse_qs(url.query).get("limit", ["200"])[0])
                    self._send(200, source.journal.entries(limit=limit, gate=source.c.dep.gate))
                else:
                    self._send(404, {"error": "not found"})
            except Reverted as err:
                self._send(404, {"error": err.reason})
            except Exception as err:  # the feed must keep serving
                self._send(500, {"error": f"{type(err).__name__}: {err}"})

    return Handler


def serve(
    source: StatusSource, port: int, host: str = "127.0.0.1"
) -> tuple[ThreadingHTTPServer, threading.Thread]:
    """Start the feed in a daemon thread. Binds to localhost by default."""
    httpd = ThreadingHTTPServer((host, port), make_handler(source))
    t = threading.Thread(target=httpd.serve_forever, name="sekisho-status", daemon=True)
    t.start()
    return httpd, t


def render(withdrawals: list[dict[str, Any]], out: Callable[[str], None] = print) -> None:
    """One line per withdrawal, for `sekisho status`."""
    if not withdrawals:
        out("no withdrawals")
    for w in withdrawals:
        t = w["timers"]
        timer = ""
        if w["status"] == "PENDING":
            timer = f", grace left {t['grace_left']} s"
        elif w["status"] == "LOCKED":
            timer = f", unlock in {t['unlock_left']} s ({w['lock_reason']})"
        verdict = w["verdict"] if w["verdict"] != "NONE" else "none"
        out(
            f"#{w['id']} {w['symbol']} {w['amount']} -> {w['recipient']}: {w['status']}{timer}; "
            f"verdict {verdict}; {w['label']}"
        )
