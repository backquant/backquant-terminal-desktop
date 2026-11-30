#!/bin/bash
# A signed release's installer: signs release/BackQuant-Terminal.dmg with the Developer ID certificate, notarises
# it with Apple and staples the ticket, so it opens without the "Open Anyway" step even offline. The app inside is
# already signed and notarised by electron-builder (electron-builder.config.js).
#
# Reads only the environment the release workflow sets (never a file in this repo): CSC_LINK (the .p12, base64),
# CSC_KEY_PASSWORD, APPLE_API_KEY (path to the .p8), APPLE_API_KEY_ID, APPLE_API_ISSUER.
set -euo pipefail
cd "$(dirname "$0")/.."

DMG="release/BackQuant-Terminal.dmg"
[ -f "$DMG" ] || { echo "No $DMG; run npm run dist first" >&2; exit 1; }
for v in CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER; do
  [ -n "${!v:-}" ] || { echo "$v is not set" >&2; exit 1; }
done

work="$(mktemp -d)"
keychain="$work/signing.keychain-db"
kc_pass="$(openssl rand -hex 24)"
cleanup() {
  security delete-keychain "$keychain" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

# A keychain of its own for this run, holding only the certificate.
( umask 077; printf '%s' "$CSC_LINK" | base64 --decode > "$work/cert.p12" )
security create-keychain -p "$kc_pass" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$kc_pass" "$keychain"
security import "$work/cert.p12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$kc_pass" "$keychain" >/dev/null
rm -f "$work/cert.p12"

identity="$(security find-identity -v -p codesigning "$keychain" | awk -F'"' '/Developer ID Application/ {print $2; exit}')"
[ -n "$identity" ] || { echo "No Developer ID Application identity in the certificate" >&2; exit 1; }

codesign --force --timestamp --sign "$identity" --keychain "$keychain" "$DMG"
xcrun notarytool submit "$DMG" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple "$DMG"
spctl --assess --type open --context context:primary-signature -v "$DMG"
echo "Signed, notarised and stapled $DMG"
