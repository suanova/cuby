#!/usr/bin/env bash
# Shared Developer ID signing configuration for the signed macOS builds.
#
# The certificate identity and the Apple notary credentials are team-specific
# and must never be committed. Values come from the environment, or from the
# signing env file that sits next to the p12 certificate:
#
#   Mac软件打包/signing.env        (override with CUBY_SIGNING_ENV_FILE)
#
# Requires CERT_DIR to be set by the caller.

MAC_SIGNING_ENV_FILE="${CUBY_SIGNING_ENV_FILE:-$CERT_DIR/signing.env}"

if [ -f "$MAC_SIGNING_ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$MAC_SIGNING_ENV_FILE"
  set +a
fi

# Derive the API key path from the key id so the file name can never drift from
# APPLE_API_KEY_ID; notarytool rejects a mismatched pair with "key not found".
if [ -z "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_KEY_ID:-}" ]; then
  APPLE_API_KEY="$CERT_DIR/AuthKey_$APPLE_API_KEY_ID.p8"
fi

: "${CSC_NAME:=}"
: "${CODESIGN_IDENTITY:=}"
: "${APPLE_API_KEY_ID:=}"
: "${APPLE_API_ISSUER:=}"
: "${APPLE_API_KEY:=}"

# Fails loudly instead of letting electron-builder fall back to whatever
# identity happens to be in the signing keychain.
mac_signing_require() {
  local missing=""

  if [ -z "$CSC_NAME" ]; then
    missing="CSC_NAME"
  fi
  if [ -z "$CODESIGN_IDENTITY" ]; then
    missing="${missing:+$missing, }CODESIGN_IDENTITY"
  fi
  if [ -z "$APPLE_API_KEY_ID" ]; then
    missing="${missing:+$missing, }APPLE_API_KEY_ID"
  fi
  if [ -z "$APPLE_API_ISSUER" ]; then
    missing="${missing:+$missing, }APPLE_API_ISSUER"
  fi

  if [ -n "$missing" ]; then
    echo "Missing macOS signing configuration: $missing" >&2
    echo "Set them as environment variables, or fill in:" >&2
    echo "  $MAC_SIGNING_ENV_FILE" >&2
    exit 1
  fi
}
