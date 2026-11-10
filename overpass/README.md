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

The machine is configured to stay running (`auto_stop_machines = 'off'`,
`min_machines_running = 1`). Do not switch it to suspend-when-idle: after
a resume the Overpass dispatcher returns HTTP 504 for several minutes,
the app falls over to public mirrors, and route planning in the field
slows from seconds to minutes (seen October 31, 2026: instant 504s at
resume and again two minutes later, 200s only after about eight minutes).

## Refreshing the data

Destroy + recreate the volume, redeploy, wait for the import:

```sh
fly volumes destroy <vol-id> -a pharos-overpass
fly volumes create overpass_db --size 15 --region ewr -a pharos-overpass
fly deploy
```

## Cost

~$2.25/mo for the 15 GB volume plus roughly $12/mo for the always-on
2 GB shared machine.

## Consumers

- `app/src/lib/overpass.ts` — endpoint chain tried in order:
  `pharos-overpass.fly.dev` → `overpass.kumi.systems` → `overpass-api.de`
  (fallbacks cover a restart or deploy and anything outside the NY
  extract).
- `tools/gen_compare_page.mts` + `tools/fill_tas_anchors.mts` — generation
  runs use the same chain.
