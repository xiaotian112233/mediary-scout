#!/usr/bin/env bash
# fast-deploy.sh — one-command release for mediary-scout.
#
# Usage:
#   bash scripts/fast-deploy.sh [path/to/release.tar.gz]
#
# Modes:
#   A) With a tarball: unpacks it over the repo (keeping node_modules/.env/.git/.next),
#      then builds the image from PREBUILT artifacts if the tarball contains
#      apps/web/.next/standalone/server.js, otherwise compiles on-host first.
#   B) Without argument: uses the current checkout, compiles on-host, then packages.
#
# The image build itself only COPYs prebuilt artifacts (Dockerfile.fast) -> seconds.
# The only potentially slow step is `npm run build:web` when compilation is needed.
set -euo pipefail

REPO=/opt/mediary-scout
TARBALL="${1:-}"
cd "$REPO"

log() { echo "[fast-deploy] $*"; }
die() { echo "[fast-deploy] ERROR: $*" >&2; exit 1; }

# ---- 0. serialize with the auto-updater (same lock file it uses) ----
LOCK="$REPO/.update.lock"
exec 9>"$LOCK"
flock -x 9 || die "another deploy/update holds the lock"
log "lock acquired"

# ---- 1. unpack tarball if given ----
NEED_BUILD=1
# A no-arg run always recompiles from the current source; drop any stale marker.
if [ -z "$TARBALL" ]; then
  rm -f "$REPO/PREBUILT.release"
fi
if [ -n "$TARBALL" ]; then
  [ -f "$TARBALL" ] || die "tarball not found: $TARBALL"
  log "unpacking $TARBALL over $REPO (keeping node_modules/.env/.git/.next)"
  # Exclude volatile/local files from the archive so a fresh package can't clobber them.
  # NOTE: .next is NOT excluded — a "prebuilt" release tarball ships compiled
  # artifacts there and we must extract them for the fast path. A source-only
  # tarball simply has no .next, and the compile step below regenerates it.
  tar -xzf "$TARBALL" -C "$REPO" \
    --exclude='./node_modules' --exclude='./.env' --exclude='./.git' \
    --exclude='./data' --exclude='./backups' || die "unpack failed"
fi

# ---- 2. decide whether we can skip compilation ----
# Only an explicit PREBUILT.release marker (shipped alongside compiled artifacts)
# authorizes skipping the build. This prevents a stale .next left in the workspace
# from silently deploying old code. Source-only tarballs have no marker -> compile.
if [ -f "$REPO/PREBUILT.release" ] && [ -f "$REPO/apps/web/.next/standalone/apps/web/server.js" ]; then
  NEED_BUILD=0
  log "PREBUILT.release marker + standalone found -> skipping next build (fast path)"
else
  # Stale artifacts must never be reused implicitly.
  rm -f "$REPO/PREBUILT.release"
fi

# ---- 3. compile if needed ----
if [ "$NEED_BUILD" = "1" ]; then
  command -v node >/dev/null || die "node not found"
  NODE_MAJ="$(node -v | sed 's/v\([0-9]*\).*/\1/')"
  [ "$NODE_MAJ" -ge 22 ] || die "node >=22 required for build, got $(node -v)"
  log "building web on host (node $(node -v))"
  START=$(date +%s)
  npm run build:web || die "build:web failed"
  log "build finished in $(( $(date +%s) - START ))s"
fi

# ---- 4. stamp BUILD_COMMIT ----
GIT_SHA="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
printf '%s' "$GIT_SHA" > "$REPO/BUILD_COMMIT"
log "stamped BUILD_COMMIT=$GIT_SHA"

# ---- 5. build the image from prebuilt artifacts (seconds) ----
# Use a clean temp build context so the repo's .dockerignore (which excludes
# .next) does not block our prebuilt artifacts. No leftover files on disk.
log "packaging image (COPY-only)"
CTX="$(mktemp -d /tmp/mediary-fastctx.XXXXXX)"
trap 'rm -rf "$CTX"' EXIT
mkdir -p "$CTX/apps/web/.next" "$CTX/scripts"
cp -a "$REPO/apps/web/.next/standalone" "$CTX/apps/web/.next/standalone"
cp -a "$REPO/apps/web/.next/static" "$CTX/apps/web/.next/static"
cp -a "$REPO/apps/web/public" "$CTX/apps/web/public"
cp -a "$REPO/scripts/reset-password.mjs" "$CTX/scripts/reset-password.mjs"
cp -a "$REPO/BUILD_COMMIT" "$CTX/BUILD_COMMIT"
cp -a "$REPO/Dockerfile.fast" "$CTX/Dockerfile"
DOCKER_MIRROR="${DOCKER_MIRROR:-}"
START=$(date +%s)
docker build -f "$CTX/Dockerfile" \
  --build-arg DOCKER_MIRROR="$DOCKER_MIRROR" \
  -t mediary-scout-web:latest "$CTX" || die "docker build failed"
log "image packaged in $(( $(date +%s) - START ))s"

# updater image is unchanged by a web-only release; rebuild it only if its source was in the tarball.
if [ -n "$TARBALL" ] && tar -tzf "$TARBALL" 2>/dev/null | grep -q '^updater/'; then
  log "updater sources changed -> rebuilding updater"
  docker compose build updater || die "updater build failed"
fi

# ---- 6. start stack ----
log "starting stack"
docker compose up -d || die "docker compose up failed"

# ---- 7. self-verify: running commit + DB-backed health ----
log "verifying running commit"
RUNNING=""
i=0
while [ "$i" -lt 20 ]; do
  RUNNING="$(docker compose exec -T web cat BUILD_COMMIT 2>/dev/null || true)"
  [ -n "$RUNNING" ] && break
  i=$((i + 1)); sleep 1
done
if [ "$RUNNING" != "$GIT_SHA" ]; then
  die "commit mismatch: expected $GIT_SHA, running '$RUNNING'"
fi
log "commit OK ($RUNNING); probing health"
i=0; READY=0
while [ "$i" -lt 60 ]; do
  if docker compose exec -T web node -e "fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
    READY=1; break
  fi
  i=$((i + 1)); sleep 1
done
[ "$READY" = "1" ] || die "health probe failed; see docker compose logs web"

log "OK: container serves $GIT_SHA and passes health. Done."
