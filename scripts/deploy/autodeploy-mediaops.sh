#!/bin/bash
# Continuous deployment for MediaOps, pull style: run from cron every few
# minutes on the Docker host. When master has a new commit whose GitHub checks
# all passed, build exactly that commit, swap the container, and wait for
# /api/ping. If the new container doesn't come up healthy, put the previous
# image back.
#
# Nothing reaches in from outside: it only reads the public repo and the public
# GitHub API (no token needed). Each commit is tried once: a failed build or a
# failed health check is remembered and not retried until master moves on.
#
#   autodeploy-mediaops.sh            deploy master if it's new and green (cron)
#   autodeploy-mediaops.sh --force    deploy master now, even if checks are pending
#                                     or it's already deployed (manual deploys)
#
# The result of every attempt goes to $LOG, and to deploy-status.json in the
# MediaOps config folder, which MediaOps writes to its own log at startup.
#
# Settings (environment, all optional):
#   REPO          owner/name on GitHub          (druboni/mediaops-dashboard)
#   BRANCH        branch to follow              (master)
#   APP_DIR       holds config/, the compose override and optional .env (/opt/mediaops)
#   BUILD_DIR     checkout to build from        (/tmp/mediaops-fresh; its name is the compose project)
#   HEALTH_URL    must answer 200 after a swap  (http://127.0.0.1:8990/api/ping)

set -uo pipefail

REPO=${REPO:-druboni/mediaops-dashboard}
BRANCH=${BRANCH:-master}
APP_DIR=${APP_DIR:-/opt/mediaops}
BUILD_DIR=${BUILD_DIR:-/tmp/mediaops-fresh}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:8990/api/ping}
IMAGE=mediaops-fresh-mediaops
STATE_DIR=$APP_DIR/autodeploy
LOG=$STATE_DIR/deploy.log
STATUS=$APP_DIR/config/deploy-status.json

FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

mkdir -p "$STATE_DIR"
exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then
  [ $FORCE = 1 ] && echo "Another deploy is running; try again shortly." >&2
  exit 0
fi

log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }
status() {   # status <result> <sha> <message>
  python3 - "$STATUS" "$1" "$2" "$3" <<'PY'
import json, sys, time
path, result, sha, msg = sys.argv[1:]
json.dump({"result": result, "sha": sha, "message": msg, "at": int(time.time() * 1000)}, open(path, "w"))
PY
}

sha=$(git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
[ -n "$sha" ] || { [ $FORCE = 1 ] && log "Couldn't read $BRANCH from GitHub"; exit 1; }
short=${sha:0:7}

if [ $FORCE = 0 ]; then
  [ "$sha" = "$(cat "$STATE_DIR/deployed" 2>/dev/null)" ] && exit 0
  [ "$sha" = "$(cat "$STATE_DIR/failed" 2>/dev/null)" ] && exit 0

  # Every check run on the commit must be finished and green; none yet = CI hasn't started.
  checks=$(curl -fsS -m 20 -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$REPO/commits/$sha/check-runs" 2>/dev/null) || { echo "$(date '+%F %T') $short github-api-unreachable" > "$STATE_DIR/last-check"; exit 0; }
  verdict=$(python3 -c '
import json, sys
runs = json.load(sys.stdin).get("check_runs", [])
if not runs or any(r["status"] != "completed" for r in runs): print("pending")
elif all(r["conclusion"] in ("success", "skipped", "neutral") for r in runs): print("green")
else: print("red " + ",".join(r["name"] for r in runs if r["conclusion"] not in ("success", "skipped", "neutral")))
' <<<"$checks")
echo "$(date '+%F %T') $short $verdict" > "$STATE_DIR/last-check"
  case "$verdict" in
    pending) exit 0 ;;
    red*)
      log "$short: checks failed (${verdict#red }); not deploying"
      echo "$sha" > "$STATE_DIR/failed"
      status checks-failed "$sha" "GitHub checks failed (${verdict#red }); still running the previous version"
      exit 0 ;;
  esac
fi

log "$short: deploying"
compose() {
  local envfile=()
  [ -f "$APP_DIR/.env" ] && envfile=(--env-file "$APP_DIR/.env")
  docker compose "${envfile[@]}" -p mediaops-fresh -f "$BUILD_DIR/docker-compose.yml" -f "$APP_DIR/docker-compose.override.yml" "$@"
}
swap() {   # replace the running container with whatever $IMAGE:latest is
  docker stop mediaops >/dev/null 2>&1
  docker rm mediaops >/dev/null 2>&1
  compose up -d --no-build >>"$LOG" 2>&1
}
healthy() {
  for _ in $(seq 1 30); do
    curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}
fail() {   # fail <message>: remember the commit so it isn't retried, record why
  log "$short: $1"
  echo "$sha" > "$STATE_DIR/failed"
  status failed "$sha" "$1"
  exit 1
}

rm -rf "$BUILD_DIR"
if ! git clone -q "https://github.com/$REPO.git" "$BUILD_DIR" >>"$LOG" 2>&1 || ! git -C "$BUILD_DIR" checkout -q "$sha" >>"$LOG" 2>&1; then
  fail "couldn't check out the commit; still running the previous version"
fi
version=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$BUILD_DIR/package.json" 2>/dev/null || echo "?")

# Keep the running image as :previous before the build replaces :latest.
had_previous=0
if docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then
  docker tag "$IMAGE:latest" "$IMAGE:previous" && had_previous=1
fi

if ! docker build -q -t "$IMAGE:latest" "$BUILD_DIR" >>"$LOG" 2>&1; then
  [ $had_previous = 1 ] && docker tag "$IMAGE:previous" "$IMAGE:latest"
  fail "v$version didn't build; still running the previous version"
fi

swap
if healthy; then
  echo "$sha" > "$STATE_DIR/deployed"
  rm -f "$STATE_DIR/failed"
  log "$short: v$version is live"
  status deployed "$sha" "v$version ($short) deployed"
  docker image prune -f >/dev/null 2>&1
  docker builder prune -f --filter until=168h >/dev/null 2>&1
  tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  exit 0
fi

log "$short: v$version didn't answer $HEALTH_URL; container log follows"
docker logs --tail 40 mediaops >>"$LOG" 2>&1
if [ $had_previous = 1 ]; then
  docker tag "$IMAGE:previous" "$IMAGE:latest"
  swap
  if healthy; then
    fail "v$version failed its health check and was rolled back"
  fi
  fail "v$version failed its health check, and the rollback didn't come up either: MediaOps is DOWN"
fi
fail "v$version failed its health check and there was no previous image to roll back to"
