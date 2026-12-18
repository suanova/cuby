#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
source "$ROOT_DIR/scripts/internal/shared/package-logging.sh"
CERT_DIR="${CUBY_MAC_CERT_DIR:-$ROOT_DIR/Mac软件打包}"
source "$ROOT_DIR/scripts/internal/shared/mac-signing-env.sh"
SIGNING_DIR="$ROOT_DIR/.signing-local"
KEYCHAIN="${CSC_KEYCHAIN:-/private/tmp/memmy-build-arm64.keychain-db}"
KEYCHAIN_PASSWORD_FILE="${CUBY_KEYCHAIN_PASSWORD_FILE:-$SIGNING_DIR/keychain-password-arm64.txt}"
FALLBACK_KEYCHAIN_PASSWORD_FILE="$SIGNING_DIR/keychain-password.txt"
P12_FILE="${CUBY_P12_FILE:-$CERT_DIR/证书.p12}"
P12_PASSWORD_FILE="${CUBY_P12_PASSWORD_FILE:-$SIGNING_DIR/p12-password.txt}"
FALLBACK_P12_PASSWORD_FILE="$CERT_DIR/证书密码.txt"
# CSC_NAME, CODESIGN_IDENTITY and the APPLE_API_* notary credentials are
# team-specific and never committed: see scripts/internal/shared/mac-signing-env.sh.
DESKTOP_VERSION="${CUBY_DESKTOP_VERSION:-$(node -p "require('$ROOT_DIR/App/shell/desktop/package.json').version")}"

case "${CUBY_ACCOUNT_CHANNEL:-phone}" in
  email)
    PACKAGE_EDITION="intl"
    ;;
  phone|"")
    PACKAGE_EDITION="cn"
    ;;
  *)
    echo "Unsupported CUBY_ACCOUNT_CHANNEL: ${CUBY_ACCOUNT_CHANNEL:-}" >&2
    exit 1
    ;;
esac

DMG="$ROOT_DIR/App/shell/desktop/release/Cuby-$DESKTOP_VERSION-darwin-arm64-signed.dmg"
ARTIFACT_NAME="Cuby-$DESKTOP_VERSION-darwin-arm64-signed.\${ext}"

log() {
  package_step_start "$*"
}

require_file() {
  local file_path="$1"
  local label="$2"

  if [ ! -f "$file_path" ]; then
    echo "Missing $label: $file_path" >&2
    exit 1
  fi
}

resolve_existing_password_file() {
  local preferred="$1"
  local fallback="$2"
  local label="$3"

  if [ -f "$preferred" ]; then
    printf '%s\n' "$preferred"
    return
  fi
  if [ -f "$fallback" ]; then
    printf '%s\n' "$fallback"
    return
  fi

  echo "Missing $label. Tried:" >&2
  echo "  $preferred" >&2
  echo "  $fallback" >&2
  exit 1
}

ensure_keychain_password() {
  mkdir -p "$SIGNING_DIR"
  chmod 700 "$SIGNING_DIR"

  if [ -f "$KEYCHAIN_PASSWORD_FILE" ]; then
    return
  fi
  if [ -f "$FALLBACK_KEYCHAIN_PASSWORD_FILE" ]; then
    cp "$FALLBACK_KEYCHAIN_PASSWORD_FILE" "$KEYCHAIN_PASSWORD_FILE"
    chmod 600 "$KEYCHAIN_PASSWORD_FILE"
    return
  fi

  openssl rand -base64 32 > "$KEYCHAIN_PASSWORD_FILE"
  chmod 600 "$KEYCHAIN_PASSWORD_FILE"
}

prepare_keychain() {
  local keychain_password
  local p12_password_file
  local p12_password

  ensure_keychain_password
  p12_password_file="$(resolve_existing_password_file "$P12_PASSWORD_FILE" "$FALLBACK_P12_PASSWORD_FILE" "p12 password file")"
  keychain_password="$(cat "$KEYCHAIN_PASSWORD_FILE")"
  p12_password="$(cat "$p12_password_file")"

  log "Preparing temporary signing keychain"
  rm -f "$KEYCHAIN"
  security create-keychain -p "$keychain_password" "$KEYCHAIN"
  security set-keychain-settings -lut 21600 "$KEYCHAIN"
  security unlock-keychain -p "$keychain_password" "$KEYCHAIN"
  security list-keychains -d user -s "$KEYCHAIN" "$HOME/Library/Keychains/login.keychain-db" /Library/Keychains/System.keychain
  security import "$P12_FILE" \
    -k "$KEYCHAIN" \
    -P "$p12_password" \
    -A \
    -T /usr/bin/codesign \
    -T /usr/bin/productsign \
    -T /usr/bin/security
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_password" "$KEYCHAIN"
  security find-identity -v -p codesigning "$KEYCHAIN"
}

sign_and_notarize_dmg() {
  require_file "$DMG" "arm64 DMG"

  log "Signing outer DMG"
  codesign --force --sign "$CODESIGN_IDENTITY" --keychain "$KEYCHAIN" "$DMG"

  log "Submitting outer DMG for Apple notarization"
  xcrun notarytool submit "$DMG" \
    --key "$APPLE_API_KEY" \
    --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" \
    --wait

  log "Stapling notarization ticket"
  xcrun stapler staple "$DMG"
}

verify_dmg() {
  log "Verifying DMG checksum"
  hdiutil verify "$DMG"

  log "Validating stapled ticket"
  xcrun stapler validate "$DMG"

  log "Checking Gatekeeper acceptance"
  spctl -a -vvv -t open --context context:primary-signature "$DMG"
}

main() {
  cd "$ROOT_DIR"
  package_log_init "mac-signed-arm64-$DESKTOP_VERSION-$PACKAGE_EDITION" "$ROOT_DIR/App/shell/desktop/release/logs"
  package_install_error_trap
  package_log "macOS signed package context: version=$DESKTOP_VERSION arch=arm64 edition=$PACKAGE_EDITION dmg=$DMG"

  mac_signing_require

  require_file "$P12_FILE" "Developer ID p12 certificate"
  require_file "$APPLE_API_KEY" "Apple API key"

  prepare_keychain

  log "Building signed arm64 app and DMG"
  export CSC_NAME
  export CSC_KEYCHAIN="$KEYCHAIN"
  export APPLE_API_KEY
  export APPLE_API_KEY_ID
  export APPLE_API_ISSUER
  bash "$ROOT_DIR/scripts/internal/mac/build-dmg.sh" \
    --arm64 \
    "$@" \
    --config.extraMetadata.version="$DESKTOP_VERSION" \
    --config.artifactName="$ARTIFACT_NAME"

  sign_and_notarize_dmg
  verify_dmg

  package_log_finish 0
  echo "Signed arm64 DMG is ready:"
  echo "  $DMG"
}

main "$@"
