#!/bin/bash
# Keeps the encode sidecar in step with the repo: run from cron on the encode
# server. When master has a new commit whose GitHub checks passed and whose
# scripts/encode-sidecar.py differs from the installed one, install it and
# restart the service. It waits for a quiet moment: while a job is copying,
# encoding, verifying or replacing, it does nothing and tries again next run
# (queued jobs are fine; a restart keeps them). If the new version doesn't come
# up, the old one is put back.
#
# Needs passwordless sudo for install/systemctl. Settings (environment):
#   REPO     owner/name on GitHub        (druboni/mediaops-dashboard)
#   BRANCH   branch to follow            (master)
#   DEST     installed script            (/opt/encode-sidecar/server.py)
#   UNIT     systemd unit                (encode-sidecar)
#   PORT     the sidecar's port          (8768)

set -uo pipefail

REPO=${REPO:-druboni/mediaops-dashboard}
BRANCH=${BRANCH:-master}
DEST=${DEST:-/opt/encode-sidecar/server.py}
UNIT=${UNIT:-encode-sidecar}
PORT=${PORT:-8768}
STATE_DIR=${STATE_DIR:-$HOME/.sidecar-autoupdate}
LOG=$STATE_DIR/update.log

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
flock -n 9 || exit 0
log() { echo "$(date '+%F %T') $*" >>"$LOG"; }

sha=$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
[ -n "$sha" ] || exit 0
[ "$sha" = "$(cat "$STATE_DIR/seen" 2>/dev/null)" ] && exit 0
short=${sha:0:7}

checks=$(curl -fsS -m 20 -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/$REPO/commits/$sha/check-runs" 2>/dev/null) || { echo "$(date '+%F %T') $short github-api-unreachable" > "$STATE_DIR/last-check"; exit 0; }
verdict=$(python3 -c '
import json, sys
runs = json.load(sys.stdin).get("check_runs", [])
if not runs or any(r["status"] != "completed" for r in runs): print("pending")
elif all(r["conclusion"] in ("success", "skipped", "neutral") for r in runs): print("green")
else: print("red")
' <<<"$checks")
echo "$(date '+%F %T') $short $verdict" > "$STATE_DIR/last-check"
[ "$verdict" = pending ] && exit 0
if [ "$verdict" = red ]; then
  log "$short: checks failed; not updating"
  echo "$sha" > "$STATE_DIR/seen"
  exit 0
fi

new=$(mktemp)
trap 'rm -f "$new"' EXIT
curl -fsS -m 30 "https://raw.githubusercontent.com/$REPO/$sha/scripts/encode-sidecar.py" -o "$new" || exit 0
if cmp -s "$new" "$DEST"; then
  echo "$sha" > "$STATE_DIR/seen"
  exit 0
fi
if ! python3 -m py_compile "$new" 2>>"$LOG"; then
  log "$short: new sidecar doesn't compile; not updating"
  echo "$sha" > "$STATE_DIR/seen"
  exit 0
fi

token=$(sudo -n sh -c ". $(dirname "$DEST")/.env && printf %s \"\$ENCODE_SIDECAR_TOKEN\"")
busy=$(curl -fsS -m 10 -H "Authorization: Bearer $token" "http://127.0.0.1:$PORT/jobs" 2>/dev/null | python3 -c '
import json, sys
jobs = json.load(sys.stdin).get("jobs", [])
print(sum(j["status"] in ("copying", "encoding", "verifying", "replacing") for j in jobs))
' 2>/dev/null)
if [ "${busy:-0}" != 0 ]; then
  exit 0   # a job is mid-flight; try again next run
fi

sudo -n cp "$DEST" "$DEST.bak-auto"
sudo -n install -m 644 "$new" "$DEST"
sudo -n systemctl restart "$UNIT"
up() {
  for _ in $(seq 1 10); do
    sleep 1
    code=$(curl -s -m 3 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "http://127.0.0.1:$PORT/jobs")
    [ "$code" = 200 ] && return 0
  done
  return 1
}
if up; then
  log "$short: sidecar updated"
else
  log "$short: new sidecar didn't come up; restoring the previous one"
  sudo -n install -m 644 "$DEST.bak-auto" "$DEST"
  sudo -n systemctl restart "$UNIT"
  up && log "$short: previous sidecar restored" || log "$short: previous sidecar didn't come up either: sidecar is DOWN"
fi
echo "$sha" > "$STATE_DIR/seen"
tail -n 1000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
