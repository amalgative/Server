#!/bin/sh
# Start Amalgative Server from this folder, whatever directory you run it from.
# The first run creates server.env (settings) and data/ beside this script.
HERE=$(cd "$(dirname "$0")" && pwd -P)
exec "$HERE/node/bin/node" "$HERE/server.mjs" "$@"
