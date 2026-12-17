#!/usr/bin/env bash
# pull-deploy.sh — Pull prebuilt GHCR image and roll out ONLY the web container.
# Keeps .env, postgres, pansou, updater, and existing volumes untouched.
#
# Usage:
#   bash scripts/pull-deploy.sh              # pulls :latest
#   bash scripts/pull-deploy.sh sha-dc03b19  # pulls a specific tag (also usable for rollback)
#   GHCR_IMAGE=ghcr.io/<owner>/<repo> bash scripts/pull-deploy.sh latest
set -euo pipefail

REPO="${REPO:-/opt/mediary-scout}"
TAG="${1:-latest}"
IMAGE_BASE="${GHCR_IMAGE:-ghcr.io/fancydirty/mediary-scout}"
IMAGE="${IMAGE_BASE}:${TAG}"
OVERRIDE_FILE="$REPO/docker-compose.ghcr.yml"

log() { echo "[pull-deploy] $*"; }
die() { echo "[pull-deploy] ERROR: $*" >&2; exit 1; }

cd "$REPO"

LOCK="$REPO/.update.lock"
exec 9>"$LOCK"
flock -x 9 || die "another deploy/update holds the lock"
log "lock acquired"

# Record previous image ID for manual rollback reference
PREV_IMAGE_ID="$(docker inspect mediary-scout-web-1 --format '{{.Image}}' 2>/dev/null || echo 'none')"
log "previous web image id: $PREV_IMAGE_ID"

log "pulling $IMAGE"
docker pull "$IMAGE" || die "docker pull failed (for private GHCR packages, run docker login ghcr.io first)"

# Write a minimal compose override so production docker-compose.yml stays untouched
cat > "$OVERRIDE_FILE" <<EOF
services:
  web:
    image: ${IMAGE}
    build: !reset null
EOF

log "recreating only web service using $OVERRIDE_FILE"
docker compose -f "$REPO/docker-compose.yml" -f "$OVERRIDE_FILE" up -d --no-deps --no-build web || die "compose up failed"

log "waiting for web healthcheck..."
HEALTH="starting"
for _ in $(seq 1 30); do
  HEALTH="$(docker inspect mediary-scout-web-1 --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || echo 'missing')"
  if [ "$HEALTH" = "healthy" ]; then
    break
  fi
  if [ "$HEALTH" = "unhealthy" ] || [ "$HEALTH" = "exited" ]; then
    die "web container became $HEALTH; rollback with: docker tag $PREV_IMAGE_ID mediary-scout-web:rollback"
  fi
  sleep 2
done

if [ "$HEALTH" != "healthy" ]; then
  log "WARNING: web container status is '$HEALTH' after 60s"
fi

RUNNING_COMMIT="$(docker compose exec -T web cat /app/BUILD_COMMIT 2>/dev/null || echo 'unknown')"
printf '%s' "$RUNNING_COMMIT" > "$REPO/BUILD_COMMIT"
log "deployed image=$IMAGE health=$HEALTH BUILD_COMMIT=$RUNNING_COMMIT"
log "previous image id for rollback: $PREV_IMAGE_ID"
