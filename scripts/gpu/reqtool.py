#!/usr/bin/env python3
"""Checks, reads and alters Sekisho request files. Standard library only: runs on any machine.

usage:
  reqtool.py check DIR              check a request directory (the interface in README.md)
  reqtool.py info FILE TOKENS_JSON  print r, e, P and the verdict of one request
  reqtool.py mutate FILE TOKENS_JSON OUTDIR
                                    write the altered copies that 60_verify_and_negative.sh feeds
                                    to cp_verify (each must be rejected)

A request file is FlashProve's request without a nonce: T token ids, then r, then e, each a 32-bit
little-endian word (docs/service.md "A request file"; SPEC section 2.3). Sekisho's layout A puts
the verdict token at P = r + 1 and the end token at P + 1 = e, so e = r + 2 < T, and the token file
is four zero bytes (docs/verifying.md "The request and the token file").
"""

from __future__ import annotations

import hashlib
import json
import re
import struct
import sys
from dataclasses import dataclass
from pathlib import Path

VOCAB = 202048  # prover/examples/target_full_f2/policy.txt, line V
NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")  # cp_prove -in names (prover/prover/arguments.h)
VERDICTS = ("CLEAN", "SUSPICIOUS")


class RequestError(ValueError):
    pass


@dataclass(frozen=True)
class Tokens:
    """The ids the codec uses. Same keys as fixtures/template/template.json."""

    T: int
    clean: int
    suspicious: int
    end: int

    @staticmethod
    def load(path: Path) -> Tokens:
        doc = json.loads(path.read_text())
        try:
            ids = doc["verdict_ids"]
            return Tokens(int(doc["T"]), int(ids["CLEAN"]), int(ids["SUSPICIOUS"]), int(doc["end_id"]))
        except (KeyError, TypeError, ValueError) as error:
            raise RequestError(
                f"{path}: needs T, verdict_ids.CLEAN, verdict_ids.SUSPICIOUS, end_id"
            ) from error

    def verdict_of(self, token: int) -> str:
        if token == self.clean:
            return "CLEAN"
        if token == self.suspicious:
            return "SUSPICIOUS"
        return "OTHER"

    def token_of(self, verdict: str) -> int:
        return self.clean if verdict == "CLEAN" else self.suspicious


@dataclass(frozen=True)
class Request:
    tokens: list[int]
    r: int
    e: int

    @property
    def P(self) -> int:
        return self.r + 1

    def to_bytes(self) -> bytes:
        return struct.pack(f"<{len(self.tokens) + 2}I", *self.tokens, self.r, self.e)


def read_request(path: Path, tokens: Tokens) -> Request:
    data = path.read_bytes()
    want = 4 * (tokens.T + 2)
    if len(data) != want:
        raise RequestError(f"{path.name}: {len(data)} bytes, expected {want} (4 x (T + 2), no nonce)")
    words = list(struct.unpack(f"<{tokens.T + 2}I", data))
    req = Request(words[: tokens.T], words[tokens.T], words[tokens.T + 1])
    if not (0 <= req.r and req.e == req.r + 2 and req.e < tokens.T):
        raise RequestError(f"{path.name}: r={req.r} e={req.e}: layout A needs e = r + 2 < T")
    bad = [i for i, t in enumerate(req.tokens) if t >= VOCAB]
    if bad:
        raise RequestError(f"{path.name}: token at position {bad[0]} is not below V = {VOCAB}")
    if tokens.verdict_of(req.tokens[req.P]) == "OTHER":
        raise RequestError(f"{path.name}: token {req.tokens[req.P]} at P = {req.P} is no verdict token")
    if req.tokens[req.P + 1] != tokens.end:
        raise RequestError(
            f"{path.name}: token at P + 1 is {req.tokens[req.P + 1]}, not the end token {tokens.end}"
        )
    return req


@dataclass(frozen=True)
class Row:
    name: str
    expected: str
    prove: bool


def read_expected(path: Path) -> list[Row]:
    rows: list[Row] = []
    for n, line in enumerate(path.read_text().splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) != 3:
            raise RequestError(
                f"{path.name} line {n}: expected 3 tab-separated fields: name, expected, prove"
            )
        name, expected, prove = (p.strip() for p in parts)
        if not NAME.match(name):
            raise RequestError(f"{path.name} line {n}: name {name!r}: 1 to 64 of A-Z a-z 0-9 _ -")
        if expected not in VERDICTS:
            raise RequestError(f"{path.name} line {n}: expected {expected!r}: CLEAN or SUSPICIOUS")
        if prove not in ("yes", "no"):
            raise RequestError(f"{path.name} line {n}: prove {prove!r}: yes or no")
        rows.append(Row(name, expected, prove == "yes"))
    if not rows:
        raise RequestError(f"{path.name}: no rows")
    if len({r.name for r in rows}) != len(rows):
        raise RequestError(f"{path.name}: a name appears twice")
    return rows


def tokens_file(directory: Path) -> Path:
    for name in ("tokens.json", "template.json"):
        if (directory / name).is_file():
            return directory / name
    raise RequestError(f"{directory}: needs tokens.json (or a copy of fixtures/template/template.json)")


def check_directory(directory: Path) -> tuple[Tokens, list[Row], dict[str, Request]]:
    tokens = Tokens.load(tokens_file(directory))
    rows = read_expected(directory / "expected.tsv")
    requests: dict[str, Request] = {}
    for row in rows:
        requests[row.name] = read_request(directory / f"{row.name}.req", tokens)
    listed = {f"{r.name}.req" for r in rows}
    extra = sorted(p.name for p in directory.glob("*.req") if p.name not in listed)
    if extra:
        raise RequestError(f"{directory}: request files not in expected.tsv: {', '.join(extra[:5])}")
    sums = directory / "sha256sums.txt"
    if sums.is_file():
        for line in sums.read_text().splitlines():
            if not line.strip():
                continue
            digest, name = line.split(maxsplit=1)
            name = name.lstrip("*")
            got = hashlib.sha256((directory / name).read_bytes()).hexdigest()
            if got != digest:
                raise RequestError(f"{name}: sha256 {got}, sha256sums.txt says {digest}")
    prefixes = {req.r for req in requests.values()}
    if len(prefixes) != 1:
        raise RequestError(
            f"{directory}: requests have different r: {sorted(prefixes)} (the template fixes P)"
        )
    for row in rows:
        if row.prove and tokens.verdict_of(requests[row.name].tokens[requests[row.name].P]) != row.expected:
            raise RequestError(f"{row.name}: prove=yes but the request's verdict token is not {row.expected}")
    return tokens, rows, requests


def mutations(req: Request, tokens: Tokens) -> dict[str, Request]:
    """Altered copies, each of which cp_verify must reject against the original proof."""

    def changed(position: int) -> Request:
        t = list(req.tokens)
        t[position] = (t[position] + 1) % VOCAB
        return Request(t, req.r, req.e)

    other = tokens.suspicious if req.tokens[req.P] == tokens.clean else tokens.clean
    swapped = list(req.tokens)
    swapped[req.P] = other
    return {
        # SPEC section 2.3 condition A: one filler token changed, first in the domain separator (P + 2)...
        "filler-domain": changed(req.P + 2),
        # ...and in the padding at the window's last position.
        "filler-padding": changed(tokens.T - 1),
        # The verdict token swapped: the binding of the verdict (SPEC section 9).
        "verdict-swapped": Request(swapped, req.r, req.e),
        # One prompt token changed (a field digit or template token before P).
        "prompt-token": changed(req.r),
    }


def main(argv: list[str]) -> int:
    try:
        if len(argv) == 2 and argv[0] == "check":
            tokens, rows, requests = check_directory(Path(argv[1]))
            r = next(iter(requests.values())).r
            proving = sum(row.prove for row in rows)
            print(f"ok: {len(rows)} requests, T={tokens.T}, r={r}, P={r + 1}, e={r + 2}, {proving} to prove")
            return 0
        if len(argv) == 3 and argv[0] == "info":
            tokens = Tokens.load(Path(argv[2]))
            req = read_request(Path(argv[1]), tokens)
            print(f"r={req.r} e={req.e} P={req.P} verdict={tokens.verdict_of(req.tokens[req.P])}")
            return 0
        if len(argv) == 4 and argv[0] == "mutate":
            tokens = Tokens.load(Path(argv[2]))
            source = Path(argv[1])
            req = read_request(source, tokens)
            out = Path(argv[3])
            out.mkdir(parents=True, exist_ok=True)
            for label, altered in mutations(req, tokens).items():
                (out / f"{source.stem}.{label}.req").write_bytes(altered.to_bytes())
                print(f"{source.stem}.{label}.req")
            return 0
    except (RequestError, OSError) as error:
        print(f"reqtool: {error}", file=sys.stderr)
        return 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
