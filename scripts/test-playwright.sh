#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

usage() {
  cat <<'USAGE'
Usage: scripts/test-playwright.sh [playwright arguments]

Starts the complete local acceptance harness, waits until every service is
ready, runs Playwright with the repository's canonical environment, and tears
the services down afterwards.

Services:
  5173  seeded HonoX web app (.env.local is loaded when present)
  5174  native Vite fixture
  5175  desktop Vite bundle
  4181  capture/offline harness used by native-offline-vault
  4182  capture harness used by admin-fold

Useful environment:
  MANORAMA_ENV_FILE                     env file for the seeded web server
                                        (default: .env.local when present)
  MANORAMA_PLAYWRIGHT_FIXTURE_ONLY      set to 1 (or pass --fixture-only) to
                                        seed synthesized local media instead
                                        of scanning the live provider albums —
                                        the CI lane mode, no credentials needed
  MANORAMA_PLAYWRIGHT_READY_TIMEOUT     readiness budget per service, seconds
                                        (default: 180)
  MANORAMA_PLAYWRIGHT_SKIP_NATIVE_BUILD set to 1 to reuse native/dist
  MANORAMA_PLAYWRIGHT_LOG_DIR           parent for server logs
                                        (default: .work/playwright-logs)

Examples:
  scripts/test-playwright.sh --workers=5
  scripts/test-playwright.sh specs/homepage.playwright.ts --workers=1
  scripts/test-playwright.sh --fixture-only --workers=5
  scripts/test-playwright.sh --list
USAGE
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  usage
  exit 0
fi

fixture_only=0
args=()
for arg in "$@"; do
  if [[ "$arg" == "--fixture-only" ]]; then
    fixture_only=1
  else
    args+=("$arg")
  fi
done
if (( ${#args[@]} )); then
  set -- "${args[@]}"
else
  set --
fi
if [[ "${MANORAMA_PLAYWRIGHT_FIXTURE_ONLY:-0}" == "1" ]]; then
  fixture_only=1
fi

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is required to run the Playwright harness" >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required for readiness checks" >&2
  exit 1
fi
if [[ ! -d "$ROOT/node_modules" ]]; then
  echo "dependencies are missing; run bun install first" >&2
  exit 1
fi

port_in_use() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    return
  fi
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null
}

for port in 5173 5174 5175 4181 4182; do
  if port_in_use "$port"; then
    echo "port $port is already listening; the harness owns these ports so state and teardown stay deterministic" >&2
    exit 1
  fi
done

if [[ "${MANORAMA_PLAYWRIGHT_SKIP_NATIVE_BUILD:-0}" != "1" ]]; then
  echo "building the native bundle for the capture harnesses…"
  bun run build:native
elif [[ ! -f "$ROOT/native/dist/index.html" ]]; then
  echo "native/dist/index.html is missing; run bun run build:native or unset MANORAMA_PLAYWRIGHT_SKIP_NATIVE_BUILD" >&2
  exit 1
fi

stamp="$(date +%Y%m%d-%H%M%S)"
log_parent="${MANORAMA_PLAYWRIGHT_LOG_DIR:-$ROOT/.work/playwright-logs}"
log_dir="$log_parent/$stamp-$$"
mkdir -p "$log_dir"

pids=()
names=()
logs=()

start_server() {
  local name="$1"
  shift
  local log="$log_dir/$name.log"
  "$@" >"$log" 2>&1 &
  local pid=$!
  pids+=("$pid")
  names+=("$name")
  logs+=("$log")
  printf 'started %-8s pid %s (log: %s)\n' "$name" "$pid" "$log"
}

print_failure_log() {
  local name="$1"
  local log="$2"
  printf '\n--- %s log (last 160 lines) ---\n' "$name" >&2
  tail -160 "$log" >&2 || true
  printf '%s\n' '--- end log ---' >&2
}

wait_ready() {
  local name="$1"
  local url="$2"
  local expected="$3"
  local pid="$4"
  local log="$5"
  local timeout="${MANORAMA_PLAYWRIGHT_READY_TIMEOUT:-180}"
  local deadline=$((SECONDS + timeout))
  local status

  while (( SECONDS < deadline )); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "$name exited before becoming ready" >&2
      print_failure_log "$name" "$log"
      exit 1
    fi
    status="$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)"
    if [[ ",$expected," == *",$status,"* ]]; then
      echo "$name ready at $url"
      return 0
    fi
    sleep 0.25
  done

  echo "$name did not become ready within ${timeout}s (last HTTP status: ${status:-none})" >&2
  print_failure_log "$name" "$log"
  exit 1
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  for pid in "${pids[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  sleep 0.4
  for pid in "${pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
  for pid in "${pids[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  echo "server logs: $log_dir"
  exit "$status"
}
trap cleanup EXIT INT TERM

# The seeded web server loads .env.local itself. MANORAMA_ENV_FILE exists so a
# linked worktree can use the main checkout's local share links without copying
# secrets or private fixture links into that worktree. Fixture-only mode skips
# the env file entirely: the seed synthesizes its media, and a deterministic
# throwaway session secret — shared with the Playwright process below, which
# mints its own cookies — replaces the checkout's real one.
env_file="${MANORAMA_ENV_FILE:-$ROOT/.env.local}"
web_command=(env)
if [[ "$fixture_only" == "1" ]]; then
  echo "fixture-only mode: synthesized seed media, no .env.local, throwaway session secret"
  # Hermetic means hermetic: bun auto-loads .env.local even without
  # --env-file, so a developer checkout's live share links would leak into
  # the fixture lane — into the seeded server, and into the Playwright
  # process whose specs gate skip decisions on those very vars. CI has no
  # such file, which is exactly the divergence the lane exists to remove.
  for source_var in MANORAMA_DEV_SOURCE_ICLOUD MANORAMA_DEV_SOURCE_MEGA MANORAMA_DEV_SOURCE_DROPBOX MANORAMA_DEV_SOURCE_GDRIVE; do
    web_command+=(-u "$source_var")
  done
  web_command+=(MANORAMA_DEV_FIXTURE_SEED=1 HOST_API_JWT_SECRET=manorama-playwright-fixture-secret-key)
  web_command+=(bun --no-env-file vite --host 127.0.0.1 --port 5173 --strictPort)
else
  web_command+=(bun)
  if [[ -f "$env_file" ]]; then
    web_command+=("--env-file=$env_file")
  fi
  web_command+=(vite --host 127.0.0.1 --port 5173 --strictPort)
fi

start_server web "${web_command[@]}"
start_server native env bunx vite --config vite.config.native-fixture.ts --host 127.0.0.1 --port 5174 --strictPort
start_server desktop env bunx vite --config vite.config.desktop.ts --host 127.0.0.1 --port 5175 --strictPort
start_server offline env CAPTURE_PORT=4181 bun .work/capture-server.ts
start_server capture env CAPTURE_PORT=4182 bun .work/capture-server.ts

wait_ready web 'http://127.0.0.1:5173/.dev-seed/login' '302' "${pids[0]}" "${logs[0]}"
wait_ready native 'http://127.0.0.1:5174/' '200' "${pids[1]}" "${logs[1]}"
wait_ready desktop 'http://127.0.0.1:5175/' '200' "${pids[2]}" "${logs[2]}"
wait_ready offline 'http://127.0.0.1:4181/__capture/status' '200' "${pids[3]}" "${logs[3]}"
wait_ready capture 'http://127.0.0.1:4182/__capture/status' '200' "${pids[4]}" "${logs[4]}"

# Canonical suite environment. CAPTURE_URL is deliberately unset: the two
# harness consumers have different canonical ports and use their own defaults.
export GALLERY_URL='http://127.0.0.1:5173'
export NATIVE_GALLERY_URL='http://127.0.0.1:5174'
export DESKTOP_URL='http://127.0.0.1:5175'
export GALLERY_VIDEO_SLUG="${GALLERY_VIDEO_SLUG:-mixed-album}"
unset CAPTURE_URL

echo "running Playwright with GALLERY_URL=$GALLERY_URL NATIVE_GALLERY_URL=$NATIVE_GALLERY_URL DESKTOP_URL=$DESKTOP_URL GALLERY_VIDEO_SLUG=$GALLERY_VIDEO_SLUG"
# Specs mint their own session cookies in the Playwright process, so the env
# file has to reach that process too — not only the seeded web server. Run
# the Playwright entrypoint through Bun rather than the bunx shim; the shim
# resolves the package without applying --env-file in a linked worktree.
playwright_command=(env)
if [[ "$fixture_only" == "1" ]]; then
  for source_var in MANORAMA_DEV_SOURCE_ICLOUD MANORAMA_DEV_SOURCE_MEGA MANORAMA_DEV_SOURCE_DROPBOX MANORAMA_DEV_SOURCE_GDRIVE; do
    playwright_command+=(-u "$source_var")
  done
  playwright_command+=(HOST_API_JWT_SECRET=manorama-playwright-fixture-secret-key MANORAMA_PLAYWRIGHT_FIXTURE_ONLY=1)
fi
playwright_command+=(bun)
if [[ "$fixture_only" == "1" ]]; then
  playwright_command+=(--no-env-file)
elif [[ -f "$env_file" ]]; then
  playwright_command+=("--env-file=$env_file")
fi
playwright_command+=("$ROOT/node_modules/.bin/playwright" test)
"${playwright_command[@]}" "$@"
