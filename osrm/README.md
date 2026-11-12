# Self-hosted OSRM (two foot profiles behind one port)

Pharos routes pedestrians with OSRM, but the public FOSSGIS profile weights
`surface=fine_gravel` ~20% worse per meter, steering routes off paths like
Central Park's reservoir running track (shorter *and* faster) onto paved
roads. We serve two profiles from one Fly app (nginx path routing, see
`nginx.conf` / `start.sh`):

| path | profile | behavior |
|---|---|---|
| `/route/v1/foot/...` | `foot-distance.lua` | `weight_name='distance'`: shortest mapped footpath |
| `/smooth/route/v1/foot/...` | `foot-smooth.lua` | + per-junction turn penalty (100 m-equiv x (angle/180)^2): ~1% longer, ~25% fewer sharp turns |

See ALGORITHM.md history / gh-pages `compare_beacons.html`.

## Rebuild the graphs (needed when the map data or a profile changes)

```sh
cd osrm
curl -L -o data/nyc.osm.pbf "https://download.bbbike.org/osm/bbbike/NewYork/NewYork.osm.pbf"
cp data/nyc.osm.pbf data-smooth/nyc-smooth.osm.pbf
docker run --rm -v "$PWD/data:/data" -v "$PWD/foot-distance.lua:/opt/foot-distance.lua:ro" \
  ghcr.io/project-osrm/osrm-backend:latest osrm-extract -p /opt/foot-distance.lua /data/nyc.osm.pbf
docker run --rm -v "$PWD/data:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-partition /data/nyc.osrm
docker run --rm -v "$PWD/data:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-customize /data/nyc.osrm
docker run --rm -v "$PWD/data-smooth:/data" -v "$PWD/foot-smooth.lua:/opt/foot-smooth.lua:ro" \
  ghcr.io/project-osrm/osrm-backend:latest osrm-extract -p /opt/foot-smooth.lua /data/nyc-smooth.osm.pbf
docker run --rm -v "$PWD/data-smooth:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-partition /data/nyc-smooth.osrm
docker run --rm -v "$PWD/data-smooth:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-customize /data/nyc-smooth.osrm
```

## Run locally (regenerating demo data, development)

```sh
docker run --rm -d --name pharos-osrm -p 5001:5000 -v "$PWD/data:/data" \
  ghcr.io/project-osrm/osrm-backend:latest \
  osrm-routed --algorithm mld --ip 0.0.0.0 /data/nyc.osrm
curl "http://localhost:5001/route/v1/foot/-73.962107,40.788892;-73.962729,40.781937?overview=false"
```

Tools honor `OSRM_FOOT_URL`, e.g.
`OSRM_FOOT_URL=http://localhost:5001/route/v1/foot npx tsx tools/run_segment_beacons.mts`.

## Deploy to Fly.io (production endpoint for the iOS app)

The machine is configured to stay running (`auto_stop_machines = 'off'`,
`min_machines_running = 1`). Do not switch it to stop- or suspend-when-idle:
after an idle stop it cold-boots on the next request and `osrm-routed`
takes about 80 seconds to load both graphs, during which nginx answers
every route request with a 502.


```sh
cd osrm
fly auth login
fly launch --copy-config --no-deploy   # first time only
fly deploy
```

Serves at `https://pharos-osrm.fly.dev/route/v1/foot/...` (shortest) and
`https://pharos-osrm.fly.dev/smooth/route/v1/foot/...` (smoothest) — the
app's pedestrian endpoints in `app/src/lib/routing.ts`.

`data/` and `data-smooth/` are gitignored (multi-GB graphs); rebuild both
before deploying.

**Config-only changes** (anything in `fly.toml`, with no routing-profile
or map-data change) must NOT go through a plain `fly deploy`: that
rebuilds the image from the local `data/` folders, and a checkout without
them ships a router with no graphs. Re-use the image that is already
running instead:

```sh
cd osrm
fly image show -a pharos-osrm          # copy the registry.fly.io/... reference
fly deploy -a pharos-osrm --image registry.fly.io/pharos-osrm@sha256:<digest>
```
