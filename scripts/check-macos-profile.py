#!/usr/bin/env python3
"""Fail unless a signed Mac app's embedded profile authorises its secure storage.

    security cms -D -i <profile> | check-macos-profile.py <bundle id> <signing cert .der>

A profile for another app, without the shared keychain group, or issued for
a different certificate embeds without complaint, and the app is then killed
at launch or opens without secure storage.
"""
import plistlib
import sys

TEAM = '373K7W3LKU'
GROUP = f'{TEAM}.manorama.shared'


def problems(profile, bundle_id, certificate):
    granted = profile.get('Entitlements', {})
    app = granted.get('com.apple.application-identifier') or granted.get('application-identifier')
    if app != f'{TEAM}.{bundle_id}':
        yield f'the profile is for {app}, not {TEAM}.{bundle_id}'
    if not {GROUP, f'{TEAM}.*'} & set(granted.get('keychain-access-groups', [])):
        yield f'the profile does not authorise {GROUP}'
    if certificate not in profile.get('DeveloperCertificates', []):
        yield 'the profile was not issued for the certificate that signed the app'


if __name__ == '__main__':
    with open(sys.argv[2], 'rb') as handle:
        found = list(problems(plistlib.loads(sys.stdin.buffer.read()), sys.argv[1], handle.read()))
    for problem in found:
        print(f'FATAL: {problem}', file=sys.stderr)
    sys.exit(1 if found else 0)
