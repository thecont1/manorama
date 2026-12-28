#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${1:?Pass the approved local test folder}"
: "${2:?Pass the lab .app path}"
umask 077
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp -R "$2/Contents/Resources/"{encoder.mlmodelc,divisions.mp02} "$out/"
app=macos/ManoramaMac
billing=macos/Billing/.build/release
xcrun swiftc -j 4 -DROLL_LAB -parse-as-library -I "$billing" "$billing/RevenueCat.o" \
  "$app"/{LocalGallery,FolderStore,LocalSchemeHandler,Trace,OAuthLoopback,AppleSignIn,NativeBridge,InvokeReply,FolderDumpScanner,RawDumpEvents,Billing,RollLab,RollPlaces}.swift \
  native/EventClustering/Sources/ManoramaEventClustering/*.swift \
  native/CollectionSearch/Sources/CollectionSearch/*.swift \
  scripts/collections/RollProbe.swift -framework StoreKit -framework CoreServices -o "$out/probe"
"$out/probe" "$1"
