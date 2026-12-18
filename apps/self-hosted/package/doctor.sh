#!/bin/sh
# Run Amalgative Server diagnostics, backups, restores, or blob offload from this package.
HERE=$(cd "$(dirname "$0")" && pwd -P)
export AMED_DATA_DIR="${AMED_DATA_DIR:-$HERE/data}"
exec "$HERE/node/bin/node" "$HERE/doctor.mjs" "$@"
