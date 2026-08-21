# pharos-overpass — self-hosted Overpass API

Serves the map-feature queries Pharos makes along routes (street crossings,
walkway forks, nearby places, surface tags) from our own Fly machine instead
of the rate-limited public instances. Companion to `osrm/` (pharos-osrm),
which answers routing; Overpass answers arbitrary tag queries, which OSRM's
preprocessed graph cannot.

Data: Geofabrik **New York state** extract (~500 MB pbf → a few GB DB),
imported once into the `overpass_db` volume. No diff updates — the parks
don't change weekly; re-import when freshness matters (below).

## First-time setup

```sh
fly auth login
cd overpass
fly apps create pharos-overpass
fly volumes create overpass_db --size 15 --region ewr -a pharos-overpass
fly deploy               # phase 1: machine stays up, import runs (~30-60 min)
fly logs                 # wait for the dispatcher to start
curl -s https://pharos-overpass.fly.dev/api/interpreter \
  --data '[out:json][timeout:10];node["highway"="crossing"](40.66,-73.98,40.67,-73.96);out count;'
```

Once the test query answers, flip `[http_service]` in fly.toml to the
steady-state settings and `fly deploy` again:

```toml
[http_service]
  internal_port = 80
  force_https = true
  auto_stop_machines = 'suspend'   # pennies when idle; ~seconds to wake
  auto_start_machines = true
  min_machines_running = 0
```

## Refreshing the data

Destroy + recreate the volume, redeploy in phase-1 config, wait for the
import, flip back to suspend:

```sh
fly volumes destroy <vol-id> -a pharos-overpass
fly volumes create overpass_db --size 15 --region ewr -a pharos-overpass
# fly.toml back to phase-1 http_service settings, then:
fly deploy
```

## Cost

~$2.25/mo for the 15 GB volume; compute is near-zero with suspend
(the machine only runs while queries arrive). Always-on would add ~$10/mo.

## Consumers

- `app/src/lib/overpass.ts` — endpoint chain tried in order:
  `pharos-overpass.fly.dev` → `overpass-api.de` (fallback covers cold
  starts and anything outside the NY extract).
- `tools/gen_compare_page.mts` + `tools/fill_tas_anchors.mts` — generation
  runs use the same chain.
