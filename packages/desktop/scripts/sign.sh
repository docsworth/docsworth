#!/bin/sh
# Signs Docsworth.app from the inside out, in the one place that says what's signed and with which rights.
#
#   packages/desktop/scripts/sign.sh <Docsworth.app> <identity>
#
# `-` signs it ad hoc, as every build is: it opens on the Mac that built it, and Gatekeeper refuses it as a
# download. A Developer ID identity signs it for others, with Apple's own timestamp, which notarizing wants.
set -eu
app=$1 identity=$2
here=$(cd "$(dirname "$0")" && pwd)
if [ "$identity" = - ]; then time=--timestamp=none; else time=--timestamp; fi
sign() { codesign --force --sign "$identity" --options runtime "$time" "$@"; }

sparkle=$app/Contents/Frameworks/Sparkle.framework
sign "$sparkle/Versions/B/Autoupdate"
sign "$sparkle/Versions/B/Updater.app"
sign "$sparkle"
# Node compiles what it runs, and needs nothing else of the hardened runtime.
sign --entitlements "$here/node.entitlements" "$app/Contents/Helpers/node"
# A hardened app loads only what its own team signed. Ad hoc there's no team, so no Sparkle, without this.
if [ "$identity" = - ]; then sign --entitlements "$here/adhoc.entitlements" "$app"; else sign "$app"; fi
codesign --verify --deep --strict "$app"
