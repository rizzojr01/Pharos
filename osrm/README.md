# Self-hosted OSRM (foot, distance-true)

Pharos routes pedestrians with OSRM, but the public FOSSGIS profile weights
`surface=fine_gravel` ~20% worse per meter, steering routes off paths like
Central Park's reservoir running track (shorter *and* faster) onto paved
roads. `foot-distance.lua` is the stock foot profile with
`weight_name = 'distance'`, so the router returns the shortest mapped
footpath. See ALGORITHM.md history / gh-pages `compare_beacons.html`.

## Rebuild the graph (needed when the map data or profile changes)

```sh
cd osrm
curl -L -o data/nyc.osm.pbf "https://download.bbbike.org/osm/bbbike/NewYork/NewYork.osm.pbf"
docker run --rm -v "$PWD/data:/data" -v "$PWD/foot-distance.lua:/opt/foot-distance.lua:ro" \
  ghcr.io/project-osrm/osrm-backend:latest osrm-extract -p /opt/foot-distance.lua /data/nyc.osm.pbf
docker run --rm -v "$PWD/data:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-partition /data/nyc.osrm
docker run --rm -v "$PWD/data:/data" ghcr.io/project-osrm/osrm-backend:latest osrm-customize /data/nyc.osrm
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

```sh
cd osrm
fly auth login
fly launch --copy-config --no-deploy   # first time only
fly deploy
```

Serves at `https://pharos-osrm.fly.dev/route/v1/foot/...` — the app's
primary pedestrian endpoint in `app/src/lib/routing.ts`.

`data/` is gitignored (multi-GB graph); rebuild it before deploying.
