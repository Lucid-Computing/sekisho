#!/usr/bin/env python3
"""Writes summary.json for one run of scripts/gpu/hf/job.sh. Standard library only.

usage: summary.py JOB_DIR STATUS STEP_REACHED

JOB_DIR is the job's local mirror of what goes to the bucket (progress.log, steps.tsv, ...). The
rest comes from the environment that job.sh sets: SEKISHO_GPU_ROOT (state.env, logs/),
SEKISHO_FIT_DIFFERS, SEKISHO_MIN_CLASS_ACCURACY, SEKISHO_STAGE_INFO, SEKISHO_GPU. The file holds
the status, the step reached, each step's duration, the commitment ID and whether it is
FlashProve's published one or our own, the scoring summary, each proof's name, size and sha256,
and every cp_verify result. It never reads the secret key directory isk/.
"""

from __future__ import annotations

import hashlib
import json
import os
import shlex
import sys
from datetime import datetime, timezone
from pathlib import Path


def read_state(path: Path) -> dict[str, str]:
    """state.env: KEY=VALUE lines that lib.sh state_set writes with printf %q."""
    state: dict[str, str] = {}
    if not path.is_file():
        return state
    for line in path.read_text(errors="replace").splitlines():
        key, sep, value = line.partition("=")
        if not sep or not key.isidentifier():
            continue
        try:
            parts = shlex.split(value)
        except ValueError:
            parts = [value]
        state[key] = parts[0] if parts else ""
    return state


def read_tsv(path: Path) -> list[dict[str, str]]:
    if not path.is_file():
        return []
    lines = [ln for ln in path.read_text(errors="replace").splitlines() if ln.strip()]
    if not lines:
        return []
    header = lines[0].split("\t")
    return [dict(zip(header, ln.split("\t"), strict=False)) for ln in lines[1:]]


def read_json(path: Path) -> object:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def last_json_block(path: Path) -> object:
    """The JSON object that score_set.py evaluate prints between a line '{' and a line '}'."""
    if not path.is_file():
        return None
    lines = path.read_text(errors="replace").splitlines()
    end = max((i for i, ln in enumerate(lines) if ln == "}"), default=-1)
    start = max((i for i, ln in enumerate(lines[: end + 1]) if ln == "{"), default=-1)
    if start < 0 or end < start:
        return None
    try:
        return json.loads("\n".join(lines[start : end + 1]))
    except ValueError:
        return None


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def key_values(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if path.is_file():
        for line in path.read_text(errors="replace").splitlines():
            key, sep, value = line.partition(": ")
            if sep:
                out[key.strip()] = value.strip()
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    job, status, reached = Path(argv[1]), argv[2], argv[3]
    root = Path(os.environ.get("SEKISHO_GPU_ROOT", "/nonexistent"))
    state = read_state(root / "state.env")
    logs = root / "logs"

    steps = []
    for row in read_tsv(job / "steps.tsv"):
        steps.append(
            {
                "step": row.get("step"),
                "exit": int(row["exit"]) if row.get("exit", "").lstrip("-").isdigit() else None,
                "started_utc": row.get("started_utc"),
                "seconds": int(row["seconds"]) if row.get("seconds", "").isdigit() else None,
            }
        )

    source = key_values(logs / "commitment-source.txt")
    commitment = {
        "id": state.get("COMMITMENT_ID") or None,
        "source": state.get("COMMITMENT_SOURCE") or None,
        "published_or_own": {
            "published": "published: equal to FlashProve examples/maverick/expected.txt",
            "own": "own fit, not FlashProve's published ID",
        }.get(state.get("COMMITMENT_SOURCE", ""), "none yet"),
        "fit_differs": state.get("FIT_DIFFERS") == "yes",
        "record": source or None,
    }

    scoring: dict[str, object] = {"pass_mark": os.environ.get("SEKISHO_MIN_CLASS_ACCURACY")}
    score_dir = Path(state["SCORE_DIR"]) if state.get("SCORE_DIR") else None
    if score_dir is not None:
        scoring["score_dir"] = str(score_dir)
        scoring["scorer"] = read_json(score_dir / "summary.json")
        scoring["evaluate"] = last_json_block(score_dir / "evaluate-pass-mark.log")
        pass_file = score_dir / "m1-check5.pass"
        scoring["m1_check5"] = "PASS" if pass_file.is_file() else "no pass file"

    proofs = []
    prove_dir = Path(state["PROVE_DIR"]) if state.get("PROVE_DIR") else None
    if prove_dir is not None and prove_dir.is_dir():
        for p in sorted(prove_dir.glob("**/out/*.proof")):
            proofs.append({"name": p.stem, "size": p.stat().st_size, "sha256": sha256(p)})

    verify = []
    if state.get("VERIFY_DIR"):
        verify = read_tsv(Path(state["VERIFY_DIR"]) / "verify.tsv")

    collected = []
    for t in sorted((root / "collect").glob("sekisho-gpu-*.tar")) if (root / "collect").is_dir() else []:
        collected.append({"name": t.name, "size": t.stat().st_size, "sha256": sha256(t)})

    utc = timezone.utc  # noqa: UP017 (Ubuntu 22.04's Python 3.10 has no datetime.UTC)
    now = datetime.now(utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    summary = {
        "status": status,
        "step_reached": reached,
        "written_utc": now,
        "fit_differs_policy": os.environ.get("SEKISHO_FIT_DIFFERS"),
        "gpu": os.environ.get("SEKISHO_GPU"),
        "stage": key_values(Path(os.environ.get("SEKISHO_STAGE_INFO", "/nonexistent"))) or None,
        "steps": steps,
        "commitment": commitment,
        "scoring": scoring,
        "proofs": proofs,
        "cp_verify": verify,
        "cp_verify_failures": sum(1 for r in verify if r.get("result") != "pass"),
        "collected": collected,
    }
    tmp = job / f"summary.json.tmp.{os.getpid()}"
    tmp.write_text(json.dumps(summary, indent=2) + "\n")
    tmp.replace(job / "summary.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
