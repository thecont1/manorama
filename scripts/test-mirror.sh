#!/usr/bin/env bash
# Run the unit suite against this working tree.
#
# Why this exists instead of a bare `bun test`:
#
# bun's test runner discovers specs by walking the working directory. This
# checkout keeps its git worktrees inside the repository at `.worktrees/`, and
# each of those carries its own `node_modules` — about a million files under the
# scan root. bun exhausts its file-descriptor budget before it can even load the
# `bunfig.toml` preload, so `bun test` at the repository root dies with
#
#     error: EMFILE reading ".../test/hono-jsx-dom.ts"
#
# Running the suite from a subdirectory instead is *not* an equivalent
# substitute. The DOM renderer that `test/hono-jsx-dom.ts` preloads is
# order-sensitive (see the note in `bunfig.toml`), and starting the scan inside
# `app/` changes which specs share a process. Measured on one commit:
#
#     bun test ./app/server.test.ts          (repo root)  30 pass / 0 fail
#     cd app && bun test ./server.test.ts              25 pass / 5 fail
#
# So the suite is mirrored into a directory that holds no worktrees and no build
# output, `node_modules` is shared by symlink, and bun runs from that root. The
# checkout is only ever read.
#
# Usage:
#   bun run test:unit              # whole suite
#   bun run test:unit -- -t 'name' # any extra arguments reach `bun test`
#   MANORAMA_TEST_ROOT=/tmp/x bun run test:unit  # parent dir for the mirror
#
# Caveat: the mirror is not a git checkout, so a spec that shells out to git, or
# one run with `-u` to rewrite snapshots, would write into the mirror rather than
# into this repository.

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Each run gets its own scratch dir so concurrent runs cannot rsync over each
# other, and `--delete` can never reach files the script did not create.
# MANORAMA_TEST_ROOT, when set, is the parent — never the mirror itself.
parent="${MANORAMA_TEST_ROOT:-${TMPDIR:-/tmp}/manorama-test-root}"
mkdir -p "$parent"
root="$(mktemp -d "$parent/run-XXXXXXXX")"
# Step out of the mirror before removing it. A delete that targets the
# current working directory is refused by the recoverable-delete runtime,
# and the mirror is 1.7GB: without this the scratch root survives every
# run and the disk fills up.
trap 'cd "$repo" && rm -rf "$root"' EXIT

# Build output and the nested worktrees are the only large subtrees; everything
# else is small enough to copy on every run.
rsync -a --delete \
  --exclude '.git/' \
  --exclude '.worktrees/' \
  --exclude 'node_modules/' \
  --exclude 'dist/' \
  --exclude 'outputs/' \
  --exclude '.work/' \
  --exclude '.wrangler/' \
  --exclude '.playwright-mcp/' \
  --exclude 'test-results/' \
  --exclude 'playwright-report/' \
  --exclude 'ios/build/' \
  --exclude 'ios/build-sim/' \
  --exclude 'ios/App/build/' \
  --exclude 'src-tauri/target/' \
  --exclude 'crates/durable/target/' \
  --exclude 'crates/durable/sdk/' \
  "$repo/" "$root/"

# One dependency tree, shared. Nested worktrees may have had their regenerable
# dependency directory removed; use the primary checkout's tree in that case.
dependencies="$repo/node_modules"
if [[ ! -d "$dependencies" ]]; then
  # The first worktree entry is always the primary checkout; asking Git beats
  # assuming the common git directory's parent is where that checkout lives.
  primary="$(git -C "$repo" worktree list --porcelain | awk '/^worktree /{ print substr($0, 10); exit }')"
  dependencies="$primary/node_modules"
fi
[[ -d "$dependencies" ]] || { printf 'Missing dependency tree: %s\n' "$dependencies" >&2; exit 1; }
ln -sfn "$dependencies" "$root/node_modules"

cd "$root"
bun test "$@"
