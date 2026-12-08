#!/usr/bin/env python3
"""M1 check 5: what the committed integer model answers at P and P + 1 for each request.

usage: score_requests.py --model-dir NEW_DIR --fit-config DIR --weights DIR --requests DIR --out DIR
                         --kl-sha256 HEX --wsums-sha256 HEX [--inbox DIR] [--device cuda]

Runs under the integer model's own Python (venv-im). It uses FlashProve's integer_model package,
which "by design, is the function that the repository's prover proves"
(integrations/vllm/integer_model/integer_model/model.py, load_from_folder and extend), on the
weights, KL.bin and policy.txt of the commitment, never the 16-bit model: the two differ in the top
token at 6.81 % of positions (guide/performance.md, "The model").

For each request it feeds all T tokens in one call. extend() returns the greedy choice after each
fed token (lowest id on ties), so choice[r] is the model's token for P, and, if the request holds
that token, choice[P] is its token for P + 1. Feeding the whole window also evaluates the range
conditions at every position, padding included, which cp_prove requires (integer_model/README.md,
"A request from the model's own reply"): a request on which extend() raises RangeConditionFailed
would get no proof.

window_ok is always about the request that holds the model's own verdict, the one that would be
proved. If the held request has the other verdict, a second call feeds that request over the whole
window: tokens[:P], the model's verdict, then tokens[P + 1:]. If the first call raises, a call on
tokens[:P] alone finds the model's verdict; when that verdict differs from the held one, the
second call decides window_ok. The column window_request says which window was checked: held,
model, or prompt (the prompt itself failed, so the model's verdict is unknown). The scores are the
package's computation, not a proof; the proofs in 50_prove.sh are what counts.

Outputs in --out: scores.tsv (one row per request) and summary.json. Exit 0 if every request
marked prove=yes is answered as expected, with the end token after it, and the request holds that
answer; 3 if not; 1 on an error. With --inbox the weights stay loaded after the first set: each new
subdirectory of the inbox that holds a file named `ready` is checked like --requests and scored
into its own scores.tsv, until a file named `stop` appears in the inbox. This lets a template be
revised without the 22 to 25 minute load (OPERATING.md, "Full size").
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from reqtool import RequestError, check_directory

SHARDS = [f"Llama-4-Maverick-17B-128E-Instruct-UD-Q4_K_XL-0000{i}-of-00005.gguf" for i in range(1, 6)]
COLUMNS = [
    "name", "expected", "prove", "request_verdict", "model_token_P", "model_verdict",
    "model_token_P1", "end_ok", "agrees_with_request", "correct", "window_ok", "seconds", "error",
    "window_request",
]  # fmt: skip


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def make_model_dir(args: argparse.Namespace) -> tuple[Path, dict]:
    """The folder load_from_folder reads (OPERATING.md "The files of a model"), and the digests
    that it checks before it opens any weight file."""
    model = args.model_dir
    model.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name in ("policy.txt", "KL.bin"):
        shutil.copyfile(args.fit_config / name, model / name)
    spec = {
        "weights": "blocks",
        "weight_settings": {
            "blocks": "gguf",
            "setup_folder": str(args.weights),
            "shards": [str(args.weights / s) for s in SHARDS],
            "verify_sums": True,  # every tensor against wsums.txt ("Verify what was loaded")
        },
    }
    (model / "integer_model.json").write_text(json.dumps(spec, indent=2) + "\n")
    digests = {
        "integer_model.json": sha256(model / "integer_model.json"),
        "policy.txt": sha256(model / "policy.txt"),
        "KL.bin": args.kl_sha256,  # the published digest (examples/maverick/expected.txt)
        "wsums.txt": args.wsums_sha256,  # the same
        "fold.txt": sha256(args.weights / "fold.txt"),
    }
    return model, {"sha256": digests}


def choices_of(model, window: list[int]) -> list[int]:  # noqa: ANN001
    """The greedy choice after each token of a fresh sequence fed `window` in one call."""
    seq = model.new_sequence()
    try:
        return [int(c) for c in model.extend(seq, window)]
    finally:
        model.free(seq)


def score_set(model, integer_model, directory: Path, out: Path) -> int:  # noqa: ANN001
    tokens, rows, requests = check_directory(directory)
    out.mkdir(parents=True, exist_ok=True)
    results = []
    for row in rows:
        req = requests[row.name]
        p = req.P
        started = time.monotonic()
        result = {
            "name": row.name, "expected": row.expected, "prove": "yes" if row.prove else "no",
            "request_verdict": tokens.verdict_of(req.tokens[p]), "model_token_P": "",
            "model_verdict": "", "model_token_P1": "", "end_ok": "", "agrees_with_request": "",
            "correct": "", "window_ok": "", "error": "", "window_request": "held",
        }  # fmt: skip
        try:
            held_fault = None
            try:
                choices = choices_of(model, req.tokens)
            except integer_model.RangeConditionFailed as error:
                held_fault = error
                result["window_request"] = "prompt"
                choices = choices_of(model, req.tokens[:p])
                result["window_request"] = "held"
            at_p = choices[req.r]
            result.update(model_token_P=str(at_p), model_verdict=tokens.verdict_of(at_p))
            if at_p == req.tokens[p]:
                if held_fault is not None:
                    raise held_fault
                at_p1 = choices[p]
            else:
                result["window_request"] = "model"
                at_p1 = choices_of(model, [*req.tokens[:p], at_p, *req.tokens[p + 1 :]])[p]
            result["window_ok"] = "yes"
            if held_fault is not None:
                result["error"] = f"held request only: RangeConditionFailed: {held_fault}"
            verdict = tokens.verdict_of(at_p)
            end_ok = at_p1 == tokens.end
            result.update(
                model_token_P1=str(at_p1),
                end_ok="yes" if end_ok else "no",
                agrees_with_request="yes" if (at_p == req.tokens[p] and at_p1 == req.tokens[p + 1]) else "no",
                correct="yes" if (verdict == row.expected and end_ok) else "no",
            )
        except integer_model.RangeConditionFailed as error:
            result.update(window_ok="no", error=f"RangeConditionFailed: {error}")
        result["seconds"] = f"{time.monotonic() - started:.2f}"
        results.append(result)
        print("\t".join(result[c] for c in COLUMNS), flush=True)

    with open(out / "scores.tsv", "w") as f:
        f.write("\t".join(COLUMNS) + "\n")
        for result in results:
            f.write("\t".join(result[c].replace("\t", " ") for c in COLUMNS) + "\n")
    confusion: dict[str, dict[str, int]] = {}
    for result in results:
        confusion.setdefault(result["expected"], {}).setdefault(result["model_verdict"] or "ERROR", 0)
        confusion[result["expected"]][result["model_verdict"] or "ERROR"] += 1
    required = [r for r in results if r["prove"] == "yes"]
    required_ok = all(
        r["correct"] == "yes" and r["agrees_with_request"] == "yes" and r["window_ok"] == "yes"
        for r in required
    )
    summary = {
        "requests": len(results),
        "correct": sum(r["correct"] == "yes" for r in results),
        "end_token_ok": sum(r["end_ok"] == "yes" for r in results),
        "range_condition_failures": sum(r["window_ok"] == "no" for r in results),
        "confusion_expected_to_model": confusion,
        "to_prove": [r["name"] for r in required],
        "to_prove_ok": required_ok,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=2), flush=True)
    return 0 if required_ok else 3


def main() -> int:
    parser = argparse.ArgumentParser(description="Score requests with the committed integer model.")
    for name in ("--model-dir", "--fit-config", "--weights", "--requests", "--out"):
        parser.add_argument(name, type=Path, required=True)
    parser.add_argument("--kl-sha256", required=True)
    parser.add_argument("--wsums-sha256", required=True)
    parser.add_argument("--inbox", type=Path)
    parser.add_argument("--device", default="cuda")
    args = parser.parse_args()
    try:
        check_directory(args.requests)  # fail before the long load
        import integer_model

        model_dir, options = make_model_dir(args)
        started = time.monotonic()
        model = integer_model.load_from_folder(model_dir, args.device, options)
        print(f"loaded in {time.monotonic() - started:.0f} s", flush=True)
        status = score_set(model, integer_model, args.requests, args.out)
        if args.inbox:
            args.inbox.mkdir(parents=True, exist_ok=True)
            print(f"inbox: {args.inbox} (make SUBDIR/ready to score SUBDIR; make stop to end)", flush=True)
            while not (args.inbox / "stop").exists():
                for sub in sorted(p for p in args.inbox.iterdir() if p.is_dir()):
                    if (sub / "ready").exists() and not (sub / "scores.tsv").exists():
                        try:
                            score_set(model, integer_model, sub, sub)
                        except RequestError as error:
                            (sub / "scores.tsv").write_text(f"error\t{error}\n")
                            print(f"{sub.name}: {error}", flush=True)
                time.sleep(5)
        return status
    except (RequestError, OSError, ValueError, MemoryError) as error:
        print(f"score_requests: {type(error).__name__}: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
