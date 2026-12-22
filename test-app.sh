#!/usr/bin/env bash
# Runs the Flutter app's tests on the Windows build machine's WSL Ubuntu,
# which has 20 threads to this server's 4. The full suite takes about a
# minute there and five here.
#
# Usage:
#   ./test-app.sh                          # full suite
#   ./test-app.sh test/tasks_editor_test.dart [more files or flutter test flags]
#   ./test-app.sh --analyze                # flutter analyze, no tests
#
# Whatever a run writes under .artifacts/ in the package, such as PNGs from a
# render test, comes back to the app folder's .artifacts/ afterwards.
#
# Another checkout tests beside this one by naming its own folders:
#   SOCKETAGENT_APP_DIR=/path/to/app SOCKETAGENT_TEST_REMOTE_DIR=/root/other-test ./test-app.sh
#
# One-time setup on the build machine: copy this server's Flutter SDK into
# WSL at /root/flutter (same version as builds, checked below), e.g.
#   tar cf - -C ~ flutter | ssh billy@10.10.10.69 wsl.exe -d Ubuntu -- tar xf - -C /root
# Tests read fonts from $HOME/flutter, which is /root/flutter for WSL's root.
#
# Runs stop before testing when any Dart file is unformatted.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${SOCKETAGENT_APP_DIR:-$(dirname "$ROOT")/socketagent-app}"
HOST="${SOCKETAGENT_TEST_HOST:-billy@10.10.10.69}"
REMOTE_DIR="${SOCKETAGENT_TEST_REMOTE_DIR:-/root/socketagent-app-test}"
WSL=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" wsl.exe -d Ubuntu)

# wsl.exe hands its arguments to a shell, so remote commands avoid quotes.
flutter_version() { sed -n 's/.*"frameworkVersion": *"\([^"]*\)".*/\1/p'; }
local_flutter="$(flutter_version < "$HOME/flutter/bin/cache/flutter.version.json")"
remote_flutter="$("${WSL[@]}" -- cat /root/flutter/bin/cache/flutter.version.json | tr -d '\r' | flutter_version)"
if [[ "$local_flutter" != "$remote_flutter" ]]; then
  echo "WSL Flutter is $remote_flutter but this server has $local_flutter. Recopy the SDK (see the header)." >&2
  exit 1
fi

# Every Dart file stays formatted. The check is local and takes about 2 s.
DART_DIRS=(lib test test_support)
unformatted="$(cd "$APP_DIR" && dart format --output=none --set-exit-if-changed "${DART_DIRS[@]}" | grep '^Changed ' || true)"
if [[ -n "$unformatted" ]]; then
  echo "$unformatted" >&2
  echo "Run: (cd $APP_DIR && dart format ${DART_DIRS[*]})" >&2
  exit 1
fi

# Session windows reach ChatProvider through a generated forwarder. A public
# member it lacks would throw inside a window, so a stale copy stops the run.
if ! (cd "$APP_DIR/tool/session_view" && dart run gen.dart --check); then
  echo "Run: (cd $APP_DIR/tool/session_view && dart run gen.dart)" >&2
  exit 1
fi

# The folder persists so .dart_tool stays warm. Source folders are replaced
# whole so files deleted here do not linger there.
"${WSL[@]}" -- mkdir -p "$REMOTE_DIR"
"${WSL[@]}" -- rm -rf "$REMOTE_DIR/lib" "$REMOTE_DIR/test" "$REMOTE_DIR/test_support" "$REMOTE_DIR/assets" "$REMOTE_DIR/scripts" "$REMOTE_DIR/.artifacts"
tar cf - -C "$APP_DIR" --exclude='.git' --exclude='build' --exclude='.dart_tool' \
  --exclude='.flutter-plugins-dependencies' --exclude='windows/flutter/ephemeral' \
  --exclude='android' --exclude='play-store' --exclude='.artifacts' . |
  "${WSL[@]}" -- tar xf - -C "$REMOTE_DIR"

if [[ "${1:-}" == "--analyze" ]]; then
  COMMAND=(analyze)
else
  COMMAND=(test -j 18 --reporter failures-only "$@")
fi
# Flutter warns on every run as root; the warning is noise here.
set +e
"${WSL[@]}" --cd "$REMOTE_DIR" -- /root/flutter/bin/flutter "${COMMAND[@]}" 2>&1 |
  grep -v -e 'run flutter as root' -e 'superuser privileges' -e '^ *$'
status="${PIPESTATUS[0]}"
set -e

# base64 keeps the archive intact through wsl.exe, which rewrites line ends.
if "${WSL[@]}" -- test -d "$REMOTE_DIR/.artifacts"; then
  "${WSL[@]}" -- tar cf "$REMOTE_DIR/.artifacts.tar" -C "$REMOTE_DIR" .artifacts
  "${WSL[@]}" -- base64 -w0 "$REMOTE_DIR/.artifacts.tar" | tr -d '\r' | base64 -d | tar xf - -C "$APP_DIR"
fi
exit "$status"
