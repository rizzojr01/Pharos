#!/bin/sh
# Runs both routers and the nginx front. If any of the three dies, exit so
# Fly restarts the machine.
set -e

osrm-routed --algorithm mld --ip 127.0.0.1 --port 5000 /data/nyc.osrm &
osrm-routed --algorithm mld --ip 127.0.0.1 --port 5001 /data-smooth/nyc-smooth.osrm &
nginx -c /etc/nginx/nginx.conf &

wait -n
exit 1
