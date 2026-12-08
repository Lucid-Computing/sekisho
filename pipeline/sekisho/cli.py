"""`sekisho` command line. SPEC § 3.

    sekisho run [--once] [--backend B] [--no-keeper] [--status-port N | --no-status]
    sekisho replay D1|D2|D3|D4|all [--backend B]
    sekisho prove --withdrawal N [--backend B] [--no-submit]
    sekisho status [--id N] [--json] [--serve [--port N]]
    sekisho keeper [--once]

Configuration comes from the environment (sekisho.config); `--deployment` names the deployment JSON.
On the mock route (MockVerifier on Anvil) every line says route=mock and "not verified by proof".
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
from collections.abc import Sequence
from pathlib import Path

import httpx

from sekisho import features
from sekisho.chain import Chain, Contracts, Deployment, Reverted, RpcError
from sekisho.config import BACKENDS, Config, ConfigError
from sekisho.features import CrossCheckError
from sekisho.fixtures import SCENARIOS, ManifestError, Replay, ReplayError
from sekisho.keeper import Keeper
from sekisho.prove import NOT_VERIFIED, ProofFailed, ProverUnavailable, VerifyError, make_backend
from sekisho.status import Journal, StatusSource, render, serve
from sekisho.submit import route_label, verdict_label
from sekisho.watch import Pipeline, Watcher, journal_context
from sekisho.wrap import WrapError, Wrapper


def _connect(cfg: Config) -> Contracts:
    if not cfg.deployment.is_file():
        raise ConfigError(
            f"no deployment JSON at {cfg.deployment}: run scripts/devnet.sh or set SEKISHO_DEPLOYMENT"
        )
    return Contracts(Chain(cfg.rpc_url), Deployment.load(cfg.deployment))


def _say(route: str, msg: str) -> None:
    if route == "mock" and NOT_VERIFIED not in msg:
        msg = f"{msg} [route=mock, {NOT_VERIFIED}]"
    print(msg, flush=True)


def _route(c: Contracts) -> str:
    return c.verifier_route(c.epoch(c.current_epoch()).verifier)


def cmd_run(cfg: Config, args: argparse.Namespace) -> int:
    """Watch, prove, submit; keeper; status feed."""
    c = _connect(cfg)
    route = _route(c)
    journal = Journal(cfg.journal, context=journal_context(c))
    pipe = Pipeline(cfg, c, journal=journal, out=lambda m: _say(route, m))
    backend = pipe.backend_for(route)
    _say(
        route,
        f"sekisho run: chain {c.chain.chain_id}, gate {c.dep.gate}, backend {backend.name}, "
        f"{route_label(route)}",
    )
    keeper = None
    if not args.no_keeper:
        keeper = Keeper(
            c, pipe.key, finalize=not args.no_finalize, out=lambda m: _say(route, m), record=journal.append
        )
    httpd = None
    if not args.no_status:
        port = args.status_port if args.status_port is not None else cfg.status_port
        httpd, _ = serve(StatusSource(c, journal, backend.name), port)
        _say(route, f"status feed on http://127.0.0.1:{httpd.server_port}/status")
    stop = threading.Event()
    try:
        for _ in pipe.run(Watcher(c, args.from_block), keeper, stop, once=args.once):
            pass
    except KeyboardInterrupt:
        stop.set()
    finally:
        if httpd is not None:
            httpd.shutdown()
    return 0


def cmd_replay(cfg: Config, args: argparse.Namespace) -> int:
    """Stage and run scenarios on a fresh devnet."""
    c = _connect(cfg)
    route = _route(c)
    backend = make_backend(cfg, route, c.chain.chain_id) if cfg.backend != "auto" else None
    replay = Replay(cfg, c, backend=backend)
    if args.scenario == "all":
        results = replay.run_all()
    else:
        results = [replay.run(args.scenario)]
    for r in results:
        _say(route, f"{r.name}: {'PASS' if r.ok else 'FAIL'}")
    return 0 if all(r.ok for r in results) else 1


def cmd_prove(cfg: Config, args: argparse.Namespace) -> int:
    """One withdrawal: read, prove, verify, wrap, and submit unless --no-submit."""
    c = _connect(cfg)
    route = _route(c)
    pipe = Pipeline(cfg, c, out=lambda m: _say(route, m))
    wid = args.withdrawal
    if not args.no_submit:
        o = pipe.process(wid)
        print(json.dumps(o.to_json(), indent=1, default=str))
        return 0 if o.state == "submitted" else 1
    ctx = features.load(c, wid)
    _say(ctx.route, f"#{wid}: cross-check passed; {json.dumps(ctx.summary())}")
    backend = pipe.backend_for(ctx.route)
    result = backend.prove(ctx, pipe.job_dir(wid))
    _say(ctx.route, f"#{wid}: verdict {verdict_label(result.verdict)} from {result.model_label}")
    if result.verify is not None:
        _say(ctx.route, f"#{wid}: cp_verify: {result.verify.reason}")
    if not result.mock and not ctx.mock_route and result.wrapped_proof is None:
        vkey = c.program_vkey(ctx.epoch.verifier)
        proof = Wrapper(cfg).wrap(ctx, result, pipe.job_dir(wid), vkey)
        _say(ctx.route, f"#{wid}: wrapped proof, {len(proof)} bytes")
    _say(ctx.route, f"#{wid}: not submitted (--no-submit); files in {pipe.job_dir(wid)}")
    return 0


def cmd_status(cfg: Config, args: argparse.Namespace) -> int:
    """Print the status, or serve the HTTP feed."""
    c = _connect(cfg)
    source = StatusSource(c, Journal(cfg.journal, context=journal_context(c)), cfg.backend)
    if args.serve:
        port = args.port if args.port is not None else cfg.status_port
        httpd, t = serve(source, port)
        print(f"status feed on http://127.0.0.1:{httpd.server_port}/status (Ctrl-C to stop)", flush=True)
        try:
            t.join()
        except KeyboardInterrupt:
            httpd.shutdown()
        return 0
    if args.id is not None:
        print(json.dumps(source.withdrawal(args.id, detail=True), indent=1, default=str))
        return 0
    if args.json:
        print(json.dumps(source.snapshot(), indent=1, default=str))
        return 0
    snap = source.snapshot()
    ep = snap["epoch"]
    print(
        f"chain {snap['chain_id']} block {snap['block']} time {snap['now']}; "
        f"gate {snap['deployment']['gate']}"
    )
    print(f"epoch {ep['index']}: verifier {ep['verifier']}, {ep['label']}")
    render(snap["withdrawals"])
    return 0


def cmd_keeper(cfg: Config, args: argparse.Namespace) -> int:
    """Run the keeper alone."""
    c = _connect(cfg)
    route = _route(c)
    journal = Journal(cfg.journal, context=journal_context(c))
    keeper = Keeper(
        c,
        cfg.key("submitter", c.chain.chain_id),
        finalize=not args.no_finalize,
        out=lambda m: _say(route, m),
        record=journal.append,
    )
    stop = threading.Event()
    try:
        while True:
            keeper.tick()
            if args.once or stop.wait(cfg.poll_seconds):
                break
    except KeyboardInterrupt:
        pass
    return 0


def parser() -> argparse.ArgumentParser:
    """The argument parser."""
    p = argparse.ArgumentParser(prog="sekisho", description="Sekisho pipeline (SPEC § 3)")
    p.add_argument("--deployment", type=Path, help="deployment JSON (default: SEKISHO_DEPLOYMENT)")
    p.add_argument("--backend", choices=BACKENDS, help="prover backend (default: SEKISHO_BACKEND or auto)")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="watch Queued events, prove, submit; keeper; status feed")
    r.add_argument("--once", action="store_true", help="one pass, then exit")
    r.add_argument("--no-keeper", action="store_true")
    r.add_argument("--no-finalize", action="store_true", help="the keeper escalates but does not finalize")
    r.add_argument("--status-port", type=int)
    r.add_argument("--no-status", action="store_true")
    r.add_argument("--from-block", type=int, default=0)
    r.set_defaults(fn=cmd_run)

    rp = sub.add_parser("replay", help="run a scripted scenario on a fresh devnet")
    rp.add_argument("scenario", choices=[*SCENARIOS, "all"])
    rp.set_defaults(fn=cmd_replay)

    pr = sub.add_parser("prove", help="one withdrawal")
    pr.add_argument("--withdrawal", type=int, required=True)
    pr.add_argument("--no-submit", action="store_true")
    pr.set_defaults(fn=cmd_prove)

    st = sub.add_parser("status", help="withdrawals, verdicts, routes, timers")
    st.add_argument("--id", type=int)
    st.add_argument("--json", action="store_true")
    st.add_argument("--serve", action="store_true", help="serve the HTTP JSON feed")
    st.add_argument("--port", type=int)
    st.set_defaults(fn=cmd_status)

    k = sub.add_parser("keeper", help="escalate after GRACE, finalize after unlockAt")
    k.add_argument("--once", action="store_true")
    k.add_argument("--no-finalize", action="store_true")
    k.set_defaults(fn=cmd_keeper)
    return p


def main(argv: Sequence[str] | None = None) -> int:
    """Entry point of the `sekisho` script."""
    args = parser().parse_args(argv)
    try:
        cfg = Config.from_env()
        if args.deployment is not None:
            cfg = cfg.with_overrides(deployment=args.deployment)
        if args.backend is not None:
            cfg = cfg.with_overrides(backend=args.backend)
        return int(args.fn(cfg, args))
    except (ConfigError, ReplayError, ManifestError) as err:
        print(f"sekisho: {err}", file=sys.stderr)
        return 2
    except (
        CrossCheckError,
        ProverUnavailable,
        ProofFailed,
        VerifyError,
        WrapError,
        Reverted,
        RpcError,
        httpx.HTTPError,
        OSError,
    ) as err:
        print(f"sekisho: {type(err).__name__}: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
