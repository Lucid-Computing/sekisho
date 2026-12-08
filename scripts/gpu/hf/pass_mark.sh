#!/usr/bin/env bash
# Applies the M1 check 5 criterion with the owner's pass mark, right after 40_score.sh. 40_score.sh
# applies it with the default floor of 90 % per clear class (pipeline/sekisho/score_set.py
# MIN_CLASS_ACCURACY). The owner may set another floor, SEKISHO_MIN_CLASS_ACCURACY (0.8 to 1). This
# script runs `score_set.py evaluate --min-class-accuracy X --pass-file` on the scores that
# 40_score.sh just wrote, so the pass file that 50_prove.sh requires exists only if the criterion
# holds at that floor; the pass file records the floor. Run as the session user. Usage:
#   pass_mark.sh MIN_CLASS_ACCURACY SCORE_DIR_BEFORE
# SCORE_DIR_BEFORE: SCORE_DIR in state.env before 40_score.sh ran (empty if none): if 40_score.sh
# recorded no new score run, there is nothing to judge.
# Exit 0 pass; 3 the criterion fails (checkpoint C6); 1 nothing to judge or an error.
set -euo pipefail
# shellcheck source=SCRIPTDIR/../lib.sh
source "$(dirname "$0")/../lib.sh"
need_linux
need_not_root
state_load
mark=${1:?usage: pass_mark.sh MIN_CLASS_ACCURACY SCORE_DIR_BEFORE}
before=${2:-}
awk -v x="$mark" 'BEGIN { exit !(x ~ /^(0\.[0-9]+|1|1\.0+)$/ && x + 0 >= 0.8 && x + 0 <= 1) }' ||
  die "pass mark $mark: a number from 0.8 to 1"
[ -n "${SCORE_DIR:-}" ] && [ "$SCORE_DIR" != "$before" ] ||
  die "40_score.sh recorded no new score run (it stopped before scoring): nothing to judge"
[ -f "$SCORE_DIR/scores.tsv" ] && [ -f "$SCORE_DIR/set.tsv" ] || die "no scores.tsv or set.tsv in $SCORE_DIR"
evaluator=$HERE/../../pipeline/sekisho/score_set.py
[ -f "$evaluator" ] || die "no $evaluator"

say "M1 check 5 with pass mark $mark per clear class (40_score.sh used the default 0.9)"
set +e
"$VENV_IM/bin/python" -B -I "$evaluator" evaluate "$SCORE_DIR/scores.tsv" "$SCORE_DIR/set.tsv" \
  --min-class-accuracy "$mark" --pass-file "$SCORE_DIR/m1-check5.pass" 2>&1 | tee "$SCORE_DIR/evaluate-pass-mark.log"
verdict=${PIPESTATUS[0]}
set -e
case $verdict in
0)
  grep -qx 'm1_check5 PASS' "$SCORE_DIR/m1-check5.pass" || die "evaluate passed but wrote no pass file"
  say "M1 check 5 passes at pass mark $mark ($SCORE_DIR/m1-check5.pass)"
  ;;
3)
  printf '%s STOP: %s\n' "[$(date -u +%H:%M:%S)]" "M1 check 5 fails at pass mark $mark (see $SCORE_DIR/evaluate-pass-mark.log). Checkpoint C6" >&2
  exit 3
  ;;
*) die "score_set.py evaluate failed with status $verdict" ;;
esac
