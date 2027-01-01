#!/bin/bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

cd "$ROOT"
xcrun swiftc -swift-version 6 \
  -DCREDENTIAL_PILOT -DCREDENTIAL_STORE_CHECKS \
  macos/ManoramaMac/CredentialStore.swift \
  macos/ManoramaMac/CredentialCustody.swift \
  macos/ManoramaMac/CredentialLifecycle.swift \
  macos/ManoramaMac/CredentialBackup.swift \
  macos/ManoramaMac/CredentialStaging.swift \
  macos/ManoramaMac/CredentialStoreLane.swift \
  macos/BoundaryTests/CredentialStoreChecks.swift \
  macos/BoundaryTests/CredentialLifecycleChecks.swift \
  macos/BoundaryTests/CredentialStagingChecks.swift \
  macos/BoundaryTests/CredentialLaneChecks.swift \
  -o "$SCRATCH/credential-lifecycle-check"
"$SCRATCH/credential-lifecycle-check"
