#!/bin/bash
# Every prepared file is in the image, whole; then the size of the image.
set -euo pipefail
IMAGE="$1"; DATA="$2"
list='find . -type f -printf "%s %f\n" | sort -k2'
diff <(cd "$DATA" && bash -c "$list") <(docker run --rm -w /data --entrypoint bash "$IMAGE" -c "$list") || { echo "the image does not hold the same files" >&2; exit 1; }
echo "image: every prepared file is in it; $(docker run --rm --entrypoint sh "$IMAGE" -c 'du -smx / 2>/dev/null | cut -f1') MB unpacked, of which data $(docker run --rm --entrypoint sh "$IMAGE" -c 'du -sm /data | cut -f1') MB; docker counts $(( $(docker image inspect -f '{{.Size}}' "$IMAGE") / 1048576 )) MB"
