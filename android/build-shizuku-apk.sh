#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="${1:-arm64}"
VERSION="${2:-$(git -C "$ROOT_DIR" describe --tags --always --dirty 2>/dev/null || echo v1.0.2)}"
VERSION_CODE="${3:-$(git -C "$ROOT_DIR" rev-list --count HEAD 2>/dev/null || echo 1)}"
OUT_DIR="$ROOT_DIR/dist"
PROJECT_DIR="$ROOT_DIR/android/shizuku"
ASSET_DIR="$(mktemp -d)"
trap 'rm -rf "$ASSET_DIR"' EXIT

case "$ARCH" in
  arm64|aarch64) GOARCH="arm64"; ZIP_ARCH="arm64" ;;
  arm|armv7)     GOARCH="arm";   ZIP_ARCH="arm" ;;
  amd64|x86_64)  GOARCH="amd64"; ZIP_ARCH="x86_64" ;;
  *) echo "Unsupported arch: $ARCH (use arm64, arm, or x86_64)" >&2; exit 1 ;;
esac

mkdir -p "$OUT_DIR"

echo "Building host-repl-agent (linux/$GOARCH, static, version=$VERSION)..."
(
  cd "$ROOT_DIR/agent-go"
  CGO_ENABLED=0 GOOS=linux GOARCH="$GOARCH" go build -trimpath \
    -ldflags="-s -w -X main.agentServerVersion=${VERSION}" \
    -o "$ASSET_DIR/host-repl-agent" .
)
test -s "$ASSET_DIR/host-repl-agent"

if [ -z "${ANDROID_HOME:-}" ] && [ -z "${ANDROID_SDK_ROOT:-}" ] && [ -d "$HOME/Android/Sdk" ]; then
  export ANDROID_HOME="$HOME/Android/Sdk"
fi
if [ -z "${JAVA_HOME:-}" ] && ! command -v java >/dev/null 2>&1; then
  echo "ERROR: Java 17+ not found. Set JAVA_HOME to a JDK before running this script." >&2
  exit 1
fi
if [ -z "${ANDROID_HOME:-}" ] && [ -z "${ANDROID_SDK_ROOT:-}" ]; then
  echo "ERROR: Android SDK not found. Set ANDROID_HOME (or ANDROID_SDK_ROOT)." >&2
  exit 1
fi

echo "Building Shizuku APK (versionName=$VERSION, versionCode=$VERSION_CODE)..."
(
  cd "$PROJECT_DIR"
  ./gradlew --no-daemon assembleRelease \
    -PhostReplAssetsDir="$ASSET_DIR" \
    -PappVersionName="$VERSION" \
    -PappVersionCode="$VERSION_CODE"
)

APK_SRC="$PROJECT_DIR/app/build/outputs/apk/release/app-release.apk"
if [ ! -f "$APK_SRC" ]; then
  echo "ERROR: APK not produced at $APK_SRC" >&2
  exit 1
fi

OUT_APK="$OUT_DIR/host-repl-agent-shizuku-${ZIP_ARCH}.apk"
cp "$APK_SRC" "$OUT_APK"
ls -lh "$OUT_APK"
echo "Done: $OUT_APK"
