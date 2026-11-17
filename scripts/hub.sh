#!/bin/sh
# Tests run the bridge against a real hub, so they need agent-autoloop's source at the commit this bridge was verified with.
# Bump HUB together with any change the tests need; AGENT_AUTOLOOP_REPO may point at a local clone.
set -e
HUB=8e96e1c8faa5238f873b4ab3721c281a2d13338e
REPO="${AGENT_AUTOLOOP_REPO:-https://github.com/KKKKhazix/agent-autoloop.git}"
cd "$(dirname "$0")/.."
if [ "$(git -C .hub rev-parse HEAD 2>/dev/null)" = "$HUB" ]; then exit 0; fi
rm -rf .hub
git init -q .hub
git -C .hub fetch -q --depth 1 "$REPO" "$HUB"
git -C .hub -c advice.detachedHead=false checkout -q FETCH_HEAD
