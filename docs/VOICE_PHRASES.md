# Pharos voice phrases ("Describe your walk")

Test script for the natural-language route planner on the **Plan** tab.
Say or type any of these into "Say or type where you want to walk", then
tap **Understand**. Pharos reads back a confirmation before it plans.

All examples use Central Park because the field-test routes and the
geocoder bias are tuned there. Swap in any named place near you.

## What the parser can and cannot do

The proxy (`proxy/prompt.mjs`) turns speech into **named places** plus a
loop flag, an optional facility stop, and a route-style hint. It does
**not** understand time, distance, or step counts.

| Works | Does not work (yet) |
| --- | --- |
| "from A to B" | "a 10 minute walk" |
| "around X and back" | "a one mile loop" |
| "from A past B to C" | "walk me somewhere quiet" |
| "with a bathroom stop" | "the same route as yesterday" |
| "from here" (uses GPS) | "north" / "toward the river" without a place name |

A request with no destination and no place name ("go for a 10 minute
walk and end up where I started") will fail with *"I didn't understand
that route. Try rephrasing."* Use a loop phrase from section C instead.

Limits: at most 3 named waypoints and 2 facility stops per request.
Facility words the parser knows: bathroom / restroom, water fountain,
bench, cafe, shelter.

## A. Getting to destination A

1. "Take me to Bethesda Fountain."
2. "Walk me from here to the Central Park Zoo."
3. "From the 90th Street entrance to the Great Lawn."
4. "I want to go from Columbus Circle to Sheep Meadow."
5. "Guide me from Engineers' Gate to the Obelisk."

Start omitted or "from here" means current GPS location. Park entrances
are resolved as the nearest street corner, which is fine because routing
snaps to the closest footpath.

## B. Destination A, then B

1. "From the Central Park Zoo to Wollman Rink, then on to the Pond."
2. "Walk me from Bethesda Terrace past Bow Bridge to Strawberry Fields."
3. "Start at Belvedere Castle, go to the Obelisk, and finish at the Met."
4. "From Tavern on the Green via Sheep Meadow to the Carousel."
5. "Take me from the Conservatory Garden through the North Woods to Harlem Meer."

"via", "past", and "through" all add a waypoint in walking order.

## C. Loops that end where you started

1. "Walk me around the reservoir and back."
2. "From the 90th Street entrance around the reservoir loop and back."
3. "Loop around the Great Lawn from here."
4. "Circle Sheep Meadow and bring me back to where I started."
5. "From Bethesda Fountain around the Lake and back to the fountain."

A loop needs one named feature to circle. Pharos pulls that feature's
outline from the map and places three waypoints around it, so the route
is a true loop and not an out-and-back on one side. If the outline is
not on the map, Pharos says *"I couldn't map the full loop, so this is
out and back."*

With several named stops plus "and back" (section B phrasing with a
return), the stops themselves define the loop and nothing is circled.

## D. Stops along the way

1. "From here to the Zoo with a bathroom stop along the way."
2. "Around the reservoir and back, and find me a water fountain."
3. "To Bethesda Fountain, with somewhere to sit on the way."
4. "From the Great Lawn to the Met, stopping at a cafe."
5. "Loop the Great Lawn with a restroom and a water fountain."

If no facility is mapped near the route, the plan still goes ahead and
the confirmation adds *"I couldn't find a bathroom along the way."*

## E. Route style hints

1. "Smoothest route from here to the Boathouse."
2. "Fewest turns to Strawberry Fields."
3. "Shortest way to the Zoo."
4. "Take me the easy way around the reservoir."
5. "Fastest walk from Columbus Circle to Sheep Meadow."

"smooth", "gentle", "fewest turns", "easy to follow" select the smooth
pedestrian profile. "shortest" and "fastest" select shortest.

## F. Failure drills

1. "Walk me around the flurble." (unknown place, expect the spoken fallback to the search boxes)
2. "Take me to the reservoir." said from another city (expect "couldn't find ... nearby")
3. "Go for a 10 minute walk." (no place named, expect "didn't understand that route")
4. Airplane mode, then any phrase (expect the spoken network error; manual planning still works)

## Proxy check without the app

```bash
curl -X POST https://pharos-nl.fly.dev/nl-route \
  -H 'Content-Type: application/json' \
  -d '{"utterance":"walk me around the reservoir and back","near":[-73.955,40.785]}'
```

Expect `roundtrip: true`, `end_query: null`, and the reservoir in
`via_queries`.
