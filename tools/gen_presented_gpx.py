#!/usr/bin/env python3
"""Emit one GPX file per route presented on the gh-pages comparison page.

Same publication filter as the page (tools/ruleset_survivors.json), same
names (e.g. sheldon__Test_Route_01__p03-p07.gpx). Each file carries the
expert's waypoints for that segment as a Soundscape-style <rte>, matching
the format of the original authoring-tool exports the segments were cut
from.

Inputs:  tools/ruleset_survivors.json
         tools/sheldon_waypoints.json, tools/russ_robbie_waypoints.json
Output:  deliverables/presented_routes_gpx/<segment>.gpx  (+ .zip)

Usage:   python3 tools/gen_presented_gpx.py
"""
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from xml.sax.saxutils import escape

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE.parent / "deliverables" / "presented_routes_gpx"

GPX_HEADER = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<gpx xmlns="http://www.topografix.com/GPX/1/1"'
    ' xmlns:gpxsc="https://microsoft.com/Soundscape"'
    ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"'
    ' xsi:schemaLocation="http://www.topografix.com/GPX/1/1'
    ' http://www.topografix.com/GPX/1/1/gpx.xsd"'
    ' version="1.1" creator="Pharos gen_presented_gpx.py">\n'
)


def gpx_for(seg: dict, expert: str, stamp: str) -> str:
    lines = [GPX_HEADER]
    lines.append("  <metadata>\n")
    lines.append(f"    <name>{escape(seg['name'])}</name>\n")
    desc = f"{expert} — {seg['park']} — as presented on the Pharos beacon comparison page"
    lines.append(f"    <desc>{escape(desc)}</desc>\n")
    lines.append(f"    <time>{stamp}</time>\n")
    lines.append("  </metadata>\n")
    lines.append("  <rte>\n")
    lines.append(f"    <name>{escape(seg['name'])}</name>\n")
    for w in seg["waypoints"]:
        lines.append(f'    <rtept lat="{w["lat"]:.6f}" lon="{w["lon"]:.6f}">\n')
        lines.append(f"      <name>{escape(w.get('name') or 'Waypoint')}</name>\n")
        if w.get("description"):
            lines.append(f"      <desc>{escape(w['description'])}</desc>\n")
        lines.append("    </rtept>\n")
    lines.append("  </rte>\n")
    lines.append("</gpx>\n")
    return "".join(lines)


def main() -> None:
    survivors = set(
        json.loads((HERE / "ruleset_survivors.json").read_text())["survivors"]
    )
    sets = [
        ("sheldon_waypoints.json", "Sheldon"),
        ("russ_robbie_waypoints.json", "Russ/Robbie"),
    ]
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    count = 0
    for fname, expert in sets:
        for seg in json.loads((HERE / fname).read_text()):
            if seg["name"] not in survivors:
                continue
            (OUT_DIR / f"{seg['name']}.gpx").write_text(gpx_for(seg, expert, stamp))
            count += 1
    shutil.make_archive(str(OUT_DIR), "zip", OUT_DIR.parent, OUT_DIR.name)
    print(f"wrote {count} GPX files -> {OUT_DIR} (+ {OUT_DIR}.zip)")


if __name__ == "__main__":
    main()
