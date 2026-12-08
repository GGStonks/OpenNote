#!/usr/bin/env bash
# Signs and installs OpenNote.ipa directly from Linux (no Mac or Sideloadly needed).
#
# Supports two signing modes:
#   1. Apple ID sideloading on Linux via `iloader`, `plumeimpactor`/`Impactor`, `sideloader`, or
#      `altserver` (for free 7-day Apple ID certificates).
#   2. Certificate + Provisioning Profile via `zsign` + `pymobiledevice3 apps install`
#      (for exported .p12 + .mobileprovision).
#
# Usage:
#   scripts/ios-install.sh [--build] [--ipa path/to/OpenNote.ipa]
#   scripts/ios-install.sh --cert dev.p12 --profile OpenNote.mobileprovision [--pass secret] [--ipa OpenNote.ipa]
#   scripts/ios-install.sh --sign-only signed.ipa --cert dev.p12 --profile OpenNote.mobileprovision

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IPA=""
BUILD=0
CERT="${IOS_CERT:-}"
PROFILE="${IOS_PROFILE:-}"
PASS="${IOS_CERT_PASS:-}"
SIGN_ONLY=""
UDID="${IOS_UDID:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --build) BUILD=1; shift ;;
    --ipa) IPA="${2:?--ipa requires a path}"; shift 2 ;;
    --cert) CERT="${2:?--cert requires a .p12 path}"; shift 2 ;;
    --profile) PROFILE="${2:?--profile requires a .mobileprovision path}"; shift 2 ;;
    --pass) PASS="${2:-}"; shift 2 ;;
    --sign-only) SIGN_ONLY="${2:?--sign-only requires output path}"; shift 2 ;;
    --udid) UDID="${2:?--udid requires device UDID}"; shift 2 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *)
      if [ -z "$IPA" ] && [ -f "$1" ]; then
        IPA="$1"; shift
      else
        echo "Unknown argument: $1" >&2; exit 1
      fi
      ;;
  esac
done

VERSION="$(node -p "require('$ROOT/package.json').version")"

if [ "$BUILD" -eq 1 ]; then
  echo "--> Building web bundle and unsigned OpenNote.ipa (v$VERSION)"
  (cd "$ROOT" && npm run build)
  IPA="${IPA:-$ROOT/releases/v$VERSION/OpenNote.ipa}"
  "$ROOT/scripts/build-ios.sh" "$IPA" "$VERSION"
fi

if [ -z "$IPA" ]; then
  if [ -f "$ROOT/releases/v$VERSION/OpenNote.ipa" ]; then
    IPA="$ROOT/releases/v$VERSION/OpenNote.ipa"
  else
    IPA="$(ls -1t "$ROOT"/releases/v*/OpenNote.ipa 2>/dev/null | head -n 1 || true)"
  fi
fi

if [ -z "$IPA" ] || [ ! -f "$IPA" ]; then
  echo "ios-install: no .ipa found. Run with --build or pass path/to/OpenNote.ipa." >&2
  exit 1
fi
echo "--> Target IPA: $IPA ($(du -h "$IPA" | cut -f1))"

install_via_pymobiledevice3() {
  local signed_ipa="$1"
  local pm3
  pm3="$(command -v pymobiledevice3 || echo "$HOME/.local/bin/pymobiledevice3")"
  if [ ! -x "$pm3" ]; then
    echo "ios-install: pymobiledevice3 not found for device installation." >&2
    exit 1
  fi
  echo "--> Checking usbmuxd & connected iOS devices..."
  if ! "$pm3" usbmux list >/dev/null 2>&1; then
    echo "ios-install: usbmuxd is not running or no device is reachable." >&2
    echo "    Start usbmuxd with: sudo systemctl start usbmuxd" >&2
    exit 1
  fi
  local args=(apps install --reconnect)
  if [ -n "$UDID" ]; then
    args+=(--udid "$UDID")
  fi
  echo "--> Installing onto iOS device via pymobiledevice3..."
  "$pm3" "${args[@]}" "$signed_ipa"
  echo "--> Done! If this is your first install with this Apple ID, trust the developer certificate in iOS Settings -> General -> VPN & Device Management."
}

# Mode 1: Direct signing with .p12 + .mobileprovision via zsign
if [ -n "$CERT" ] || [ -n "$PROFILE" ]; then
  [ -n "$CERT" ] && [ -f "$CERT" ] || { echo "ios-install: certificate not found: $CERT" >&2; exit 1; }
  [ -n "$PROFILE" ] && [ -f "$PROFILE" ] || { echo "ios-install: provisioning profile not found: $PROFILE" >&2; exit 1; }
  command -v zsign >/dev/null 2>&1 || {
    echo "ios-install: 'zsign' is required for .p12 signing. Install zsign-bin (AUR) or use an Apple-ID sideloader." >&2
    exit 1
  }
  OUT_SIGNED="${SIGN_ONLY:-$(mktemp --suffix=.ipa)}"
  trap '[ -z "$SIGN_ONLY" ] && rm -f "$OUT_SIGNED"' EXIT
  zargs=(-k "$CERT" -m "$PROFILE" -o "$OUT_SIGNED")
  [ -n "$PASS" ] && zargs+=(-p "$PASS")
  echo "--> Signing IPA with zsign..."
  zsign "${zargs[@]}" "$IPA"
  if [ -n "$SIGN_ONLY" ]; then
    echo "--> Signed IPA written to: $SIGN_ONLY"
    exit 0
  fi
  install_via_pymobiledevice3 "$OUT_SIGNED"
  exit 0
fi

# Mode 2: Free Apple ID sideloaders on Linux (no Mac or Sideloadly required)
if command -v systemctl >/dev/null 2>&1 && ! systemctl is-active --quiet usbmuxd 2>/dev/null; then
  echo "Note: usbmuxd service is inactive. If your iPad/iPhone is plugged in via USB, run: sudo systemctl enable --now usbmuxd" >&2
fi

for tool in iloader plumeimpactor Impactor sideloader altserver; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "--> Launching $tool with $IPA..."
    exec "$tool" "$IPA"
  fi
done

cat >&2 <<EOF
ios-install: no Apple-ID sideloader or .p12 certificate tool found on this PC yet.

To sign & install OpenNote.ipa directly from this Linux PC with your Apple ID (no Mac needed):
  1. Install iloader + usbmuxd (available in CachyOS/Arch repos):
       sudo pacman -S usbmuxd iloader
       sudo systemctl enable --now usbmuxd
     (Alternative AUR tools: plumeimpactor-appimage or sideloader-bin)
  2. Connect your iPad/iPhone via USB (tap "Trust This Computer"), then re-run:
       scripts/ios-install.sh "$IPA"

Or if you have an exported .p12 + .mobileprovision:
  scripts/ios-install.sh --cert your.p12 --profile OpenNote.mobileprovision --ipa "$IPA"
EOF
exit 1
