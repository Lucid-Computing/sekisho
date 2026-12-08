"""AGENTS.md style rule for Solidity: custom errors, not revert strings."""

from __future__ import annotations

import re

from sekisho.codec import REPO_ROOT

CONTRACTS = REPO_ROOT / "contracts"
# `revert("...")`, `require(cond, "...")` and bare `require(cond)` all bypass custom errors.
FORBIDDEN = re.compile(r'\brevert\s*\(\s*"|\brequire\s*\(')


def _code(line: str) -> str:
    """The line without a trailing // comment (good enough for this repository's style)."""
    return line.split("//", 1)[0]


def test_no_revert_strings_or_require_in_contracts() -> None:
    offenders = []
    for folder in ("src", "script", "test"):
        for path in sorted((CONTRACTS / folder).rglob("*.sol")):
            for n, line in enumerate(path.read_text().splitlines(), 1):
                if FORBIDDEN.search(_code(line)):
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{n}: {line.strip()}")
    assert not offenders, "use custom errors, not revert strings or require:\n" + "\n".join(offenders)
