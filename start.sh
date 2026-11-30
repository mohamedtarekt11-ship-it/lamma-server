#!/usr/bin/env bash
# Start the «اللمة» game server. Usage: ./start.sh  (PORT=8080 ./start.sh)
set -e
cd "$(dirname "$0")"
exec node server.mjs
