#!/usr/bin/env bash
set -euo pipefail

# Desktop builds share this entrypoint but never use the Android release flow.
if [[ "${1:-}" == "--windows" ]]; then
  shift
  exec "$(cd "$(dirname "$0")" && pwd)/build-windows-app.sh" "$@"
fi
if [[ "${1:-}" == "--web" ]]; then
  shift
  exec "$(cd "$(dirname "$0")" && pwd)/build-web-app.sh" "$@"
fi

# SocketAgent App Build Script
#
# Usage:
#   ./build-app.sh                     # Build APK on remote build machine
#   ./build-app.sh --flavor play       # Build the Play APK for validation
#   ./build-app.sh --flavor play --bundle  # Build the Play Store AAB
#   ./build-app.sh --deploy            # Build, bump patch, deploy to GitHub
#   ./build-app.sh --deploy --bump minor   # Build, bump minor, deploy
#   ./build-app.sh --deploy --skip-desktop # Deploy Android only
#
# A deploy also builds the Windows app and attaches SocketAgent-windows-x64.zip
# to the GitHub release, plus the signed desktop installer, which downloads that
# zip. The installer only changes when its setup does, so deploys never sign.
# When setup has changed, the deploy stops before changing anything until
# build-windows-desktop-installer.sh --sign has built and recorded a new one.

REPO_ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO_PARENT="$(cd "$REPO_ROOT/.." && pwd)"
APP_DIR="${SOCKETAGENT_APP_DIR:-$REPO_PARENT/socketagent-app}"
PUBSPEC="$APP_DIR/pubspec.yaml"
VERSION_FILE="$REPO_ROOT/app-version.json"
SERVER_REPO="Yllib/socketagent"
APK_PATH="$APP_DIR/build/app/outputs/flutter-apk/app-release.apk"
AAB_PATH="$APP_DIR/build/app/outputs/bundle/playRelease/app-play-release.aab"
APP_ID_OVERRIDE="${SOCKETAGENT_APPLICATION_ID:-}"
SIGN_RELEASES="${SOCKETAGENT_SIGN_RELEASES:-1}"
SIGNING_KEY="${SOCKETAGENT_GIT_SIGNING_KEY:-$HOME/.ssh/id_rsa.pub}"

FLUTTER_BIN="${FLUTTER_BIN:-/opt/flutter/bin}"
export PATH="$FLUTTER_BIN:/home/rdp/Android/Sdk/platform-tools:$PATH"

# ── Remote build config ──
REMOTE_HOST="billy@10.10.10.69"
REMOTE_DIR="C:/Users/billy/socketagent-app-build"
REMOTE_FLUTTER="C:/Users/billy/Downloads/flutter/flutter/bin/flutter.bat"
REMOTE_ANDROID_HOME="C:/Users/billy/AppData/Local/Android/Sdk"

BUMP="patch"
DEPLOY=false
FLAVOR="direct"
BUNDLE=false
SKIP_DESKTOP=false

while [[ $# -gt 0 ]]; do
  case $1 in
    --deploy) DEPLOY=true; shift ;;
    --flavor) FLAVOR="$2"; shift 2 ;;
    --bundle) BUNDLE=true; shift ;;
    --skip-desktop) SKIP_DESKTOP=true; shift ;;
    --local) echo "Local app builds are disabled. Use the remote build machine."; exit 1 ;;
    --bump) BUMP="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; echo "Usage: $0 [--flavor direct|play] [--bundle] [--deploy] [--bump major|minor|patch] [--skip-desktop]"; exit 1 ;;
  esac
done

if [[ "$FLAVOR" != "direct" && "$FLAVOR" != "play" ]]; then
  echo "Invalid flavor: $FLAVOR (use direct or play)" >&2
  exit 1
fi
if $DEPLOY && [[ "$FLAVOR" != "direct" ]]; then
  echo "GitHub deployment is only available for the direct flavor." >&2
  exit 1
fi
if $BUNDLE && [[ "$FLAVOR" != "play" ]]; then
  echo "App bundles are only supported for the Play flavor." >&2
  exit 1
fi
if $BUNDLE && $DEPLOY; then
  echo "Play app bundles cannot use the direct GitHub deployment flow." >&2
  exit 1
fi

if $BUNDLE; then
  BUILD_KIND="appbundle"
  ARTIFACT_LABEL="Play app bundle"
  ARTIFACT_PATH="$AAB_PATH"
  REMOTE_ARTIFACT_RELATIVE="build/app/outputs/bundle/playRelease/app-play-release.aab"
else
  BUILD_KIND="apk"
  ARTIFACT_LABEL="$FLAVOR APK"
  ARTIFACT_PATH="$APK_PATH"
  REMOTE_ARTIFACT_RELATIVE="build/app/outputs/flutter-apk/app-${FLAVOR}-release.apk"
fi

# Before any version bump, so a refusal leaves nothing to undo.
DESKTOP_INSTALLER="$APP_DIR/build/windows/packages/SocketAgent-Desktop-Setup.exe"
if $DEPLOY && ! $SKIP_DESKTOP; then
  "$REPO_ROOT/build-windows-desktop-installer.sh" --check "$DESKTOP_INSTALLER"
fi
"$REPO_ROOT/check-flutter-version.sh" "$REMOTE_HOST" "$REMOTE_FLUTTER"

git_signed() {
  if [[ "$SIGN_RELEASES" == "0" || "$SIGN_RELEASES" == "false" || "$SIGN_RELEASES" == "off" ]]; then
    git "$@"
  else
    git -c gpg.format=ssh -c user.signingkey="$SIGNING_KEY" "$@"
  fi
}

git_commit_release() {
  local message="$1"
  if git diff --cached --quiet; then
    echo "No staged changes for: $message"
    return 0
  fi
  if [[ "$SIGN_RELEASES" == "0" || "$SIGN_RELEASES" == "false" || "$SIGN_RELEASES" == "off" ]]; then
    git commit -m "$message"
  else
    git_signed commit -S -m "$message"
  fi
}

git_tag_release() {
  local tag="$1"
  local message="$2"
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    echo "Tag already exists: $tag"
    return 0
  fi
  if [[ "$SIGN_RELEASES" == "0" || "$SIGN_RELEASES" == "false" || "$SIGN_RELEASES" == "off" ]]; then
    git tag -a "$tag" -m "$message"
  else
    git_signed tag -s "$tag" -m "$message"
  fi
}

if $DEPLOY && [[ ! "$SIGN_RELEASES" =~ ^(0|false|off)$ ]]; then
  [[ -f "$SIGNING_KEY" ]] || { echo "Signing key not found: $SIGNING_KEY"; exit 1; }
fi

if [[ ! -e "$APP_DIR/.git" || ! -f "$PUBSPEC" ]]; then
  echo "SocketAgent app repo not found: $APP_DIR" >&2
  echo "Set SOCKETAGENT_APP_DIR to its absolute path if it is not beside the server repo." >&2
  exit 1
fi

# ── Read current version ──
CURRENT=$(grep '^version:' "$PUBSPEC" | sed 's/version: //' | cut -d+ -f1)
BUILD=$(grep '^version:' "$PUBSPEC" | sed 's/version: //' | cut -d+ -f2)
ORIGINAL_VERSION_LINE=$(grep '^version:' "$PUBSPEC")
VERSION_BUMPED=false
APP_VERSION_COMMITTED=false

restore_version_on_failure() {
  local code=$?
  if $VERSION_BUMPED && ! $APP_VERSION_COMMITTED; then
    sed -i "s/^version: .*/$ORIGINAL_VERSION_LINE/" "$PUBSPEC"
    echo "Restored pubspec version after failed build/deploy."
  fi
  exit "$code"
}
trap restore_version_on_failure ERR

echo "Checking remote build machine ($REMOTE_HOST)..."
ssh -o BatchMode=yes -o ConnectTimeout=10 "$REMOTE_HOST" "echo ok" >/dev/null

if $DEPLOY; then
  # ── Bump version ──
  IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"
  case $BUMP in
    major) MAJOR=$((MAJOR + 1)); MINOR=0; PATCH=0 ;;
    minor) MINOR=$((MINOR + 1)); PATCH=0 ;;
    patch) PATCH=$((PATCH + 1)) ;;
    *) echo "Invalid bump: $BUMP (use major, minor, or patch)"; exit 1 ;;
  esac
  BUILD=$((BUILD + 1))
  NEW_VERSION="$MAJOR.$MINOR.$PATCH"
  echo "Bumping: $CURRENT → $NEW_VERSION+$BUILD"
  sed -i "s/^version: .*/version: $NEW_VERSION+$BUILD/" "$PUBSPEC"
  VERSION_BUMPED=true
else
  NEW_VERSION="$CURRENT"
  echo "Building $FLAVOR v$CURRENT (no version bump)"
fi

# ── Build Android artifact ──
echo "Building $ARTIFACT_LABEL on remote ($REMOTE_HOST)..."
if [[ -n "$APP_ID_OVERRIDE" ]]; then
  echo "Using Android applicationId override: $APP_ID_OVERRIDE"
fi
BUILD_START=$SECONDS

# Sync app source to remote via tar (Windows SSH doesn't have rsync).
# Releases start from an empty folder. Test builds keep build/, .dart_tool
# and android/.gradle so Gradle, Dart and libsodium build incrementally, and
# replace only the source folders so files deleted here do not linger there.
if $DEPLOY || $BUNDLE; then
  REMOTE_CLEAN="if (Test-Path '$REMOTE_DIR') { Remove-Item '$REMOTE_DIR' -Recurse -Force };"
else
  REMOTE_CLEAN="Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '$REMOTE_DIR/lib','$REMOTE_DIR/third_party','$REMOTE_DIR/test','$REMOTE_DIR/test_support','$REMOTE_DIR/assets','$REMOTE_DIR/scripts','$REMOTE_DIR/android/app/src';"
fi
echo "  Syncing source..."
tar cf - -C "$APP_DIR" \
  --exclude='.git' \
  --exclude='build' \
  --exclude='.dart_tool' \
  --exclude='.gradle' \
  --exclude='.idea' \
  --exclude='*.iml' \
  --exclude='.flutter-plugins-dependencies' \
  . | ssh "$REMOTE_HOST" "powershell -Command \"$REMOTE_CLEAN New-Item -ItemType Directory -Path '$REMOTE_DIR' -Force | Out-Null; Set-Location '$REMOTE_DIR'; tar xf -\""

# Build on remote
echo "  Building on remote..."
REMOTE_APP_ID_ASSIGNMENT=""
if [[ -n "$APP_ID_OVERRIDE" ]]; then
  REMOTE_APP_ID_ASSIGNMENT="\$env:SOCKETAGENT_APPLICATION_ID='$APP_ID_OVERRIDE'; "
fi
# Direct test builds go to one phone, so they compile only arm64. Releases
# and Play builds keep every ABI.
TARGET_PLATFORMS=""
if ! $DEPLOY && [[ "$FLAVOR" == "direct" ]]; then
  TARGET_PLATFORMS="--target-platform android-arm64 "
fi
BUILD_LOG="$(mktemp)"
trap - ERR
set +e
ssh "$REMOTE_HOST" "powershell -ExecutionPolicy Bypass -Command \"${REMOTE_APP_ID_ASSIGNMENT}\$env:ANDROID_HOME='$REMOTE_ANDROID_HOME'; Set-Location '$REMOTE_DIR'; & ./scripts/android-build-env.ps1; \$artifact='$REMOTE_ARTIFACT_RELATIVE'; Remove-Item \$artifact -Force -ErrorAction SilentlyContinue; & '$REMOTE_FLUTTER' build '$BUILD_KIND' --release --flavor '$FLAVOR' $TARGET_PLATFORMS--dart-define 'SOCKETAGENT_DISTRIBUTION=$FLAVOR' 2>&1; exit \$LASTEXITCODE\"" 2>&1 | tee "$BUILD_LOG" | while read -r line; do
  echo "  [remote] $line"
done
REMOTE_BUILD_EXIT=${PIPESTATUS[0]}
set -e
trap restore_version_on_failure ERR
if [[ $REMOTE_BUILD_EXIT -ne 0 ]]; then
  if $BUNDLE && grep -Fq "Release app bundle failed to strip debug symbols from native libraries." "$BUILD_LOG"; then
    echo "  Flutter hit its known app-bundle symbol-check failure; validating the generated bundle before accepting it."
  else
    rm -f "$BUILD_LOG"
    echo "Remote Flutter build failed with exit code $REMOTE_BUILD_EXIT." >&2
    exit "$REMOTE_BUILD_EXIT"
  fi
fi
rm -f "$BUILD_LOG"

if ! $BUNDLE; then
  # Refuse to publish a stale or mislabeled APK. Android's manifest parser runs
  # before the artifact is copied or any release commits are made.
  echo "  Verifying embedded app version..."
  REMOTE_BADGING="$(ssh "$REMOTE_HOST" "powershell -NoProfile -Command \"\$aapt = Get-ChildItem '$REMOTE_ANDROID_HOME/build-tools' -Recurse -Filter aapt.exe | Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName; if (-not \$aapt) { throw 'aapt.exe not found' }; \$badging = & \$aapt dump badging '$REMOTE_DIR/$REMOTE_ARTIFACT_RELATIVE'; \$badging | Select-Object -First 1\"" | tr -d '\r')"
  echo "  [remote] $REMOTE_BADGING"
  if [[ "$REMOTE_BADGING" != *"versionName='$NEW_VERSION'"* ]]; then
    echo "Embedded APK version name does not match release: expected $NEW_VERSION" >&2
    exit 1
  fi
  if [[ "$REMOTE_BADGING" != *"versionCode='$BUILD'"* ]]; then
    echo "Embedded APK version code does not match release: expected $BUILD" >&2
    exit 1
  fi
  REMOTE_PERMISSIONS="$(ssh "$REMOTE_HOST" "powershell -NoProfile -Command \"\$aapt = Get-ChildItem '$REMOTE_ANDROID_HOME/build-tools' -Recurse -Filter aapt.exe | Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName; if (-not \$aapt) { throw 'aapt.exe not found' }; & \$aapt dump permissions '$REMOTE_DIR/$REMOTE_ARTIFACT_RELATIVE'\"" | tr -d '\r')"
  if [[ "$REMOTE_PERMISSIONS" != *"android.permission.REQUEST_INSTALL_PACKAGES"* ]]; then
    echo "$FLAVOR APK is missing user-initiated package installation permission." >&2
    exit 1
  fi
  if [[ "$FLAVOR" == "play" && "$REMOTE_PERMISSIONS" != *"com.android.vending.BILLING"* ]]; then
    echo "Play APK is missing Google Play Billing permission." >&2
    exit 1
  fi
  if [[ "$FLAVOR" == "play" && "$REMOTE_PERMISSIONS" == *"android.permission.SCHEDULE_EXACT_ALARM"* ]]; then
    echo "Play APK must not request exact alarm access." >&2
    exit 1
  fi
  if [[ "$FLAVOR" == "play" && "$REMOTE_PERMISSIONS" == *"android.permission.SYSTEM_ALERT_WINDOW"* ]]; then
    echo "Play APK must not request display-over-other-apps access." >&2
    exit 1
  fi
  if [[ "$FLAVOR" == "direct" && "$REMOTE_PERMISSIONS" == *"com.android.vending.BILLING"* ]]; then
    echo "Direct APK must not request Google Play Billing permission." >&2
    exit 1
  fi
fi

# Copy artifact back
echo "  Copying $ARTIFACT_LABEL back..."
mkdir -p "$(dirname "$ARTIFACT_PATH")"
scp "$REMOTE_HOST:$REMOTE_DIR/$REMOTE_ARTIFACT_RELATIVE" "$ARTIFACT_PATH"

if $BUNDLE; then
  unzip -tq "$ARTIFACT_PATH" >/dev/null
  jarsigner -verify "$ARTIFACT_PATH" >/dev/null
  BUNDLE_ENTRIES_FILE="$(mktemp)"
  unzip -Z1 "$ARTIFACT_PATH" > "$BUNDLE_ENTRIES_FILE"
  for abi in arm64-v8a armeabi-v7a x86_64; do
    if ! grep -Fqx "base/lib/$abi/libapp.so" "$BUNDLE_ENTRIES_FILE"; then
      rm -f "$BUNDLE_ENTRIES_FILE"
      echo "Play app bundle is missing base/lib/$abi/libapp.so." >&2
      exit 1
    fi
    NATIVE_CHECK_FILE="$(mktemp)"
    unzip -p "$ARTIFACT_PATH" "base/lib/$abi/libapp.so" > "$NATIVE_CHECK_FILE"
    if readelf -S "$NATIVE_CHECK_FILE" | grep -Eq '\.(debug_info|symtab)'; then
      rm -f "$NATIVE_CHECK_FILE"
      echo "Play app bundle contains unstripped Dart native symbols for $abi." >&2
      exit 1
    fi
    rm -f "$NATIVE_CHECK_FILE"
  done
  rm -f "$BUNDLE_ENTRIES_FILE"
  echo "  App bundle signature, archive, ABIs, and stripped native libraries verified."
fi

ELAPSED=$((SECONDS - BUILD_START))
echo "Remote build completed in ${ELAPSED}s"
echo "Artifact: $ARTIFACT_PATH"
APK_SHA256="$(sha256sum "$ARTIFACT_PATH" | awk '{print $1}')"
APK_SIZE="$(stat -c%s "$ARTIFACT_PATH")"
APK_CERT_SHA256=""
APKSIGNER="${APKSIGNER:-}"
if [[ -z "$APKSIGNER" ]]; then
  APKSIGNER="$(find "${ANDROID_HOME:-/home/rdp/Android/Sdk}/build-tools" -name apksigner -type f 2>/dev/null | sort -V | tail -1 || true)"
fi
if $BUNDLE; then
  APK_CERT_SHA256=""
elif [[ -n "$APKSIGNER" && -x "$APKSIGNER" ]]; then
  APK_CERT_SHA256="$("$APKSIGNER" verify --print-certs "$ARTIFACT_PATH" 2>/dev/null | awk -F': ' '/Signer #1 certificate SHA-256 digest/ {print $2; exit}' | tr -d ':\r')"
else
  # The Linux server intentionally delegates Android builds to the Windows
  # desktop, so apksigner may only exist alongside that remote Android SDK.
  APK_CERT_SHA256="$(ssh "$REMOTE_HOST" "powershell -Command \"\$apksigner = Get-ChildItem '$REMOTE_ANDROID_HOME/build-tools' -Recurse -Filter apksigner.bat | Sort-Object FullName | Select-Object -Last 1 -ExpandProperty FullName; & \$apksigner verify --print-certs '$REMOTE_DIR/$REMOTE_ARTIFACT_RELATIVE'\"" 2>/dev/null | awk -F': ' '/Signer #1 certificate SHA-256 digest/ {print $2; exit}' | tr -d ':\r')"
fi
echo "Artifact SHA-256: $APK_SHA256"
if [[ -n "$APK_CERT_SHA256" ]]; then
  echo "Signing cert SHA-256: $APK_CERT_SHA256"
fi

if ! $DEPLOY; then
  echo ""
  echo "=== Build complete ==="
  echo "Flavor: $FLAVOR"
  echo "Artifact: $ARTIFACT_PATH"
  echo "Run with --deploy to bump version and publish to GitHub."
  exit 0
fi

# ── Commit app repo ──
cd "$APP_DIR"
git add -A
git_commit_release "Release v$NEW_VERSION"
APP_VERSION_COMMITTED=true
git push

# ── Update app-version.json and push ──
cd "$REPO_ROOT"
cat > "$VERSION_FILE" << EOF
{
  "version": "$NEW_VERSION",
  "url": "https://github.com/$SERVER_REPO/releases/download/v$NEW_VERSION/app-release.apk",
  "sha256": "$APK_SHA256",
  "size": $APK_SIZE,
  "signingCertSha256": "$APK_CERT_SHA256"
}
EOF

git add "$VERSION_FILE"
git_commit_release "Release app v$NEW_VERSION"
git_tag_release "v$NEW_VERSION" "SocketAgent v$NEW_VERSION"
git push
git push origin "v$NEW_VERSION"

# ── Create GitHub release with APK ──
echo "Creating GitHub release v$NEW_VERSION..."
gh release create "v$NEW_VERSION" "$ARTIFACT_PATH" \
  --repo "$SERVER_REPO" \
  --title "SocketAgent v$NEW_VERSION" \
  --notes "App version $NEW_VERSION" \
  --latest

# ── Build and attach the desktop app ──
DESKTOP_URL=""
if $SKIP_DESKTOP; then
  echo "Skipping the desktop app (--skip-desktop)."
else
  echo ""
  echo "Building the Windows desktop app..."
  "$REPO_ROOT/build-windows-app.sh" --release-checks
  # The zip goes first. Desktop apps update when a release has the installer,
  # and the installer downloads the newest release's zip.
  gh release upload "v$NEW_VERSION" "$APP_DIR/build/windows/packages/SocketAgent-windows-x64.zip" --repo "$SERVER_REPO"
  gh release upload "v$NEW_VERSION" "$DESKTOP_INSTALLER" --repo "$SERVER_REPO"
  DESKTOP_URL="${SOCKETAGENT_DOWNLOAD_URL:-https://rubanoenterprises.com/socketagent_desktop_installer.exe}"
fi

echo ""
echo "=== Deploy complete ==="
echo "Version: $NEW_VERSION"
echo "Release: https://github.com/$SERVER_REPO/releases/tag/v$NEW_VERSION"
echo "Users will see the update banner on next app launch."
if [[ -n "$DESKTOP_URL" ]]; then
  echo "Desktop installer: $DESKTOP_URL"
else
  echo "Desktop app: not attached (--skip-desktop)."
fi
