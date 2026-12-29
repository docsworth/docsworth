#!/bin/sh
# Makes the disk image that holds the app.
#
#   packages/desktop/scripts/image.sh <folder> <image> <format>
#
# Tried again when it fails: on a busy Mac macOS now and then can't, and can the next time.
set -eu
for wait in 2 5 10 0; do
  rm -f "$2"
  if said=$(hdiutil create -volname Docsworth -srcfolder "$1" -fs APFS -format "$3" "$2" 2>&1); then exit 0; fi
  sleep "$wait"
done
echo "$said" >&2
exit 1
