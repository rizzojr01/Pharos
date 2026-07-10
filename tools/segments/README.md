# Processed route segments — 30 trips + app beacon outputs

The 30 point-to-point route segments from Zipei's `processed_routes_direct`
package (15 Central Park + 15 Prospect Park, split from the original
Russ-authored GPX routes), each run through the Pharos app's exact in-app
pipeline (`fetchRoute("pedestrian")` → `autotune`, 5 ft drift / 20 ft step).
Produced by [`tools/run_segment_beacons.mts`](../run_segment_beacons.mts).

Start/end per segment come from
`processed_routes_direct/manifests/app_route_requests.csv`
(`origin_lat/lon` → `destination_lat/lon`); route names are the manifest
`segment_id`s.

## Two files per segment

| file | contents |
| ---- | -------- |
| `<segment_id>_startstop.json` | the start/stop locations — `{ name, start, end }`, coordinates `[lon, lat]` (same schema as `tools/routes.json`) |
| `<segment_id>_app_output.json` | the app's outputs — routed polyline (`routeCoords`) + placed `beacons` (both `[lon, lat]`), plus backend, route length, straight-line length, beacon count, worst drift, and the autotuned angle / chord-cap / min-spacing |

`beacons[0]` / `beacons[last]` are the route-snapped start/end. Note the GPX
waypoints were not pre-snapped to the path network, so the routed endpoints may
sit a few feet from the raw manifest coordinates (OSRM snaps to the nearest
walkable path, exactly as the app does).

## Aggregates (mirror `tools/prospect/`)

| file | contents |
| ---- | -------- |
| `segment_routes_out.json` | all 30 start-stops (drop-in `routes.json` shape) |
| `segment_beacons_output.json` | full structured result per segment |
| `segment_beacons_output.csv` | flat rows `route,beacon_index,lat,lon,is_endpoint` |
| `segment_beacons_output.txt` | human-readable per-segment list + summary |

CSV/TXT report **lat, lon**; JSON keeps the app-internal **[lon, lat]**.

## Reproducibility

Routing is deterministic. To regenerate:

```bash
node --experimental-strip-types tools/run_segment_beacons.mts
```

All 30 routed via the OSRM-foot backend; worst drift across every segment is
≤ 5 ft (the autotune target); 1076 beacons total, mean 35.9 per segment.
