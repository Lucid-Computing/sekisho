#!/usr/bin/env bash
# Builds the staging directory for the Hugging Face Job: only what the job needs, never the whole
# repository. Runs on your machine (macOS or Linux). Usage:
#   scripts/gpu/hf/stage.sh OUT_DIR
# OUT_DIR gets:
#   scripts/gpu/**                  the session's scripts (no __pycache__)
#   pipeline/sekisho/score_set.py   40_score.sh and hf/pass_mark.sh run its `evaluate` (standard
#                                   library only)
#   requests/                       the request set that `make score-set` built, checked with
#                                   reqtool.py and against the lists committed in fixtures/score-set
#   STAGE-INFO                      the Sekisho commit, whether the tree was dirty, the date
#   MANIFEST                        sha256 of every other file; job.sh checks it before it starts
# SEKISHO_SCORE_SET_DOMAIN=sepolia stages the Sepolia set instead (score_set.py build --domain sepolia:
# fixtures/score-set/sepolia and its requests/), whose rows are bound to chain 11155111 and the CREATE3
# gates of fixtures/scenarios/sepolia. The default, anvil, is the devnet set.
# It refuses to stage a file that looks like a secret (.env, keys, tokens). OUT_DIR must be new,
# empty, or an earlier staging directory (it holds STAGE-INFO and MANIFEST) that was never
# submitted; that one is replaced. Use a new OUT_DIR for every launch (launch.sh, header).
set -euo pipefail

die() {
  echo "stage.sh: STOP: $*" >&2
  exit 1
}
[ $# -eq 1 ] || die "usage: scripts/gpu/hf/stage.sh OUT_DIR"
out=$1
repo=$(cd "$(dirname "$0")/../../.." && pwd)
domain=${SEKISHO_SCORE_SET_DOMAIN:-anvil}
case $domain in
anvil) lists=$repo/fixtures/score-set ;;
sepolia) lists=$repo/fixtures/score-set/sepolia ;;
*) die "SEKISHO_SCORE_SET_DOMAIN=$domain: use anvil or sepolia" ;;
esac
requests=$lists/requests

if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum "$@"; }
else
  sha() { shasum -a 256 "$@"; }
fi

# ---- the output directory ----
case $out in
/*) ;;
*) out=$PWD/$out ;;
esac
case /$out/ in
*/../* | */./*) die "OUT_DIR $out: give a path without . or .. parts" ;;
esac
out=${out%/}
case $out in
'' | "$HOME" | "$repo" | "$repo/"*) die "refusing OUT_DIR $out: choose a new directory outside the repository" ;;
esac
# A directory that launch.sh submitted is never staged again: hf keeps its old files in the
# jobs-artifacts folder that its path maps to (scripts/gpu/hf/launch.sh).
[ ! -e "$out.launched" ] || die "$out was already submitted ($out.launched): stage into a new directory"
if [ -e "$out" ]; then
  [ -d "$out" ] || die "$out exists and is not a directory"
  if [ -n "$(ls -A "$out")" ]; then
    [ -f "$out/STAGE-INFO" ] && [ -f "$out/MANIFEST" ] ||
      die "$out is not empty and not an earlier staging directory: choose another"
    rm -rf "$out"
  fi
fi
mkdir -p "$out"
out=$(cd "$out" && pwd)

# ---- the request set: built, checked, and equal to the committed lists ----
build="make score-set"
[ "$domain" = anvil ] || build="(cd pipeline && uv run python -m sekisho.score_set build --domain $domain)"
[ -d "$requests" ] || die "no $requests: run $build first"
python3 -I "$repo/scripts/gpu/reqtool.py" check "$requests" >/dev/null ||
  die "reqtool.py check fails on $requests: run $build again"
for f in expected.tsv set.tsv sha256sums.txt; do
  cmp -s "$requests/$f" "$lists/$f" ||
    die "$requests/$f differs from $lists/$f: run $build again"
done
if command -v uv >/dev/null 2>&1; then
  (cd "$repo/pipeline" && uv run --quiet python -m sekisho.score_set check --domain "$domain") ||
    die "the committed request lists are stale (score_set check --domain $domain): run $build and commit the lists"
else
  echo "note: uv not found, so the lists were not rebuilt to check they are fresh (make score-set does it)" >&2
fi

# ---- copy ----
mkdir -p "$out/scripts" "$out/pipeline/sekisho" "$out/requests"
(cd "$repo/scripts" && find gpu -type f ! -path '*/__pycache__/*' ! -name '*.pyc' ! -name '.DS_Store' -print) |
  while IFS= read -r f; do
    mkdir -p "$out/scripts/$(dirname "$f")"
    cp -p "$repo/scripts/$f" "$out/scripts/$f"
  done
cp -p "$repo/pipeline/sekisho/score_set.py" "$out/pipeline/sekisho/score_set.py"
find "$requests" -maxdepth 1 -type f ! -name '.DS_Store' -exec cp -p {} "$out/requests/" \;

# ---- the demo rows only (default; owner decision of 4 December 2026) ----
# SEKISHO_STAGE_ALL=1 stages all 106 rows. By default only the prove=yes rows go: D1 and the five
# D2 withdrawals. The 100 synthetic rows are not the point of the demo; dropping them saves 10 to 30
# minutes of scoring. The criterion then needs every staged row right (one clean row, five drain rows).
if [ "${SEKISHO_STAGE_ALL:-0}" != 1 ]; then
  python3 -I - "$out/requests" <<'PY'
import sys
from pathlib import Path

d = Path(sys.argv[1])
keep = []
for line in (d / "expected.tsv").read_text().splitlines():
    if line and not line.startswith("#") and line.split("\t")[2] == "yes":
        keep.append(line.split("\t")[0])
if sorted(keep) != sorted(["D1", "D2", "D2-w1", "D2-w2", "D2-w3", "D2-w4"]):
    sys.exit(f"unexpected prove=yes rows: {keep}")


def filt(name: str, pick) -> None:  # keep comments, the header and the rows of `keep`
    p = d / name
    lines = p.read_text().splitlines(keepends=True)
    p.write_text("".join(ln for ln in lines if pick(ln)))


filt("expected.tsv", lambda ln: ln.startswith("#") or ln.split("\t")[0] in keep)
filt("set.tsv", lambda ln: ln.startswith("#") or ln.startswith("name\t") or ln.split("\t")[0] in keep)
filt("sha256sums.txt", lambda ln: ln.split()[-1][: -len(".req")] in keep)
for req in d.glob("*.req"):
    if req.stem not in keep:
        req.unlink()
print(f"staged the demo rows only: {', '.join(keep)}")
PY
  python3 -I "$repo/scripts/gpu/reqtool.py" check "$out/requests" >/dev/null ||
    die "reqtool.py check fails on the demo-only request set"
fi

# ---- no secrets ----
bad_names=$(cd "$out" && find . -type f \( -iname '.env' -o -iname '.env.*' -o -iname '*.env' -o -iname '*.pem' \
  -o -iname '*.key' -o -iname 'id_rsa*' -o -iname 'id_ed25519*' -o -iname 'id_ecdsa*' -o -iname '*.p12' \
  -o -iname '*.pfx' -o -iname '*credential*' -o -iname '*secret*' -o -iname '*token*' -o -iname '.netrc' \
  -o -iname '.npmrc' -o -iname '.pypirc' \) ! -name 'tokens.json' -print)
[ -z "$bad_names" ] || {
  rm -rf "$out"
  die "refusing to stage files that look like secrets: $bad_names"
}
# Text that looks like a key or a token: PEM private keys, Hugging Face, GitHub, OpenAI-style and AWS
# tokens, and assignments of a PRIVATE_KEY, *_TOKEN or *_SECRET to a literal value.
pattern='-----BEGIN [A-Z ]*PRIVATE KEY-----|hf_[A-Za-z0-9]{30,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{30,}|AKIA[0-9A-Z]{16}|(PRIVATE_KEY|_TOKEN|_SECRET)=["'"'"']?[A-Za-z0-9/+_-]{16,}'
bad_text=$(grep -rIlE -e "$pattern" "$out" || true)
[ -z "$bad_text" ] || {
  rm -rf "$out"
  die "refusing to stage files whose text looks like a key or a token: $bad_text"
}

# ---- STAGE-INFO and MANIFEST ----
commit=$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)
dirty=unknown
if git -C "$repo" rev-parse >/dev/null 2>&1; then
  if [ -z "$(git -C "$repo" status --porcelain -- scripts/gpu pipeline/sekisho/score_set.py fixtures/score-set fixtures/scenarios)" ]; then
    dirty=no
  else
    dirty=yes
  fi
fi
{
  echo "sekisho_commit: $commit"
  echo "sekisho_dirty: $dirty (git status of the staged paths only: scripts/gpu, pipeline/sekisho/score_set.py, fixtures/score-set, fixtures/scenarios)"
  echo "score_set_domain: $domain"
  echo "staged_utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "requests: $(find "$out/requests" -name '*.req' | wc -l | tr -d ' ') request files"
  echo "requests_sha256sums_sha256: $(sha "$out/requests/sha256sums.txt" | cut -d' ' -f1)"
} >"$out/STAGE-INFO"
(cd "$out" && find . -type f ! -name MANIFEST -print | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r f; do sha "$f"; done) >"$out/MANIFEST"

count=$(wc -l <"$out/MANIFEST" | tr -d ' ')
bytes=$(find "$out" -type f -exec cat {} + | wc -c | tr -d ' ')
[ "$bytes" -lt 20000000 ] || die "the staging directory holds $bytes bytes: more than the job needs"
echo "staged $count files ($bytes bytes) in $out"
cat "$out/STAGE-INFO"
