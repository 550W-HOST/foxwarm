#!/bin/sh
# Restarts the public gateway with the current config, then checks the site.
cd "$(dirname "$0")" || exit 1
kill "$(cat run/gateway.pid)" 2>/dev/null
sleep 0.5
setsid nohup node bin/gateway.mjs >/dev/null 2>&1 </dev/null &
sleep 1
echo "gateway restarted"
port=$(sed -n 's/.*"listen": *\([0-9]*\).*/\1/p' config/gateway.json)
code=$(curl --noproxy '*' -s -o /dev/null -w '%{http_code}' "http://localhost:$port/")
echo "GET / -> $code"
[ "$code" = 200 ]
