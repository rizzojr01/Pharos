# Pharos voice phrases ("Describe your walk")

Test script for the natural-language route planner on the **Plan** tab.
Say or type any of these into "Say or type where you want to walk", then
tap **Understand**. Pharos reads back a confirmation before it plans.

All examples use Central Park because the field-test routes and the
geocoder bias are tuned there. Swap in any named place near you.

## What the parser can and cannot do

The proxy (`proxy/prompt.mjs`) turns speech into **named places** plus a
loop flag, an optional facility stop, a route-style hint, and, for
open-ended requests, a **duration or distance**. The app (`app/src/lib/
nlRoute.ts`) does the geometry: it looks up the park you are standing in
and the named features within a short walk, hands those names to the
model so it can repair speech-to-text slips ("central park sue" -> Zoo),
builds candidate loops for "a 20 minute walk", and asks one clarifying
question when a phrase has two plausible readings.

| Works | Does not work (yet) |
| --- | --- |
| "from A to B" | "walk me somewhere quiet" (no place, no length) |
| "around X and back" | "the same route as yesterday" |
| "from A past B to C" | "north" / "toward the river" without a place name |
| "with a bathroom stop" | |
| "from here" (uses GPS) | |
| "a 10 minute walk" / "a one mile loop" (section G) | |

Limits: at most 3 named waypoints and 2 facility stops per request.
Facility words the parser knows: bathroom / restroom, water fountain,
bench, cafe, shelter.

Hidden assumptions the planner applies: a walk stays in the park you are
in; "a walk" with no destination ends where it started; a destination
outside your park is read back with a warning ("... is outside Central
Park, about 1.2 miles away") and only planned after you confirm.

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
3. "Take me to Prospect Park." said from inside Central Park (expect the read-back to warn it is outside the park and offer Confirm anyway / Cancel)
4. Airplane mode, then any phrase (expect the spoken network error; manual planning still works)

## Proxy check without the app

```bash
curl -X POST https://pharos-nl.fly.dev/nl-route \
  -H 'Content-Type: application/json' \
  -d '{"utterance":"walk me around the reservoir and back","near":[-73.955,40.785]}'
```

Expect `roundtrip: true`, `end_query: null`, and the reservoir in
`via_queries`.

## G. Open-ended walks (co-planning)

1. "I want to go on a twenty minute walk."
2. "Take me for a walk." (no length: Pharos assumes 20 minutes)
3. "A one mile loop from here."
4. "Stretch my legs for ten minutes."
5. "A half hour walk, smooth route."

Pharos builds up to three candidate loops that start and end where you
are, each past two mapped landmarks at about the right distance, routes
every candidate before offering it (a loop the router cannot build is
never suggested, and one that collapsed into an out-and-back is dropped
when a real loop exists), and reads them out with their real length
("Option 1: past Bethesda Fountain and Bow Bridge, about 1.1 miles, 22
minutes"). Pick one, then Confirm. With no landmarks nearby it offers
three compass-spread loops instead and rescales them to hit the length.

## H. Clarification

1. "Take me to central park center." (expect: "Did you mean the Central
   Park Zoo, or the center of Central Park?" with answer buttons)
2. "Walk me to the fountain." when two named fountains are nearby.

Tap an answer (or say the whole request again). Pharos never asks twice:
the answer is appended to your request and planning continues.

## I. Generic places and "near me"

1. "Take me from the library to Bethesda Fountain."
2. "Walk me to the nearest pharmacy."
3. "From here to a playground."
4. "To the subway station, with a water fountain on the way."
5. "From Lincoln Center to the bus stop."

A generic word with no proper name (library, pharmacy, playground, cafe,
subway station, bus stop, museum, supermarket, bank, post office, and
about twenty more) means the nearest one. Pharos looks these up by
distance on its own map server and reads back the real name ("from
Manhattan Library to Bethesda Fountain"). Named places are searched
around you first, so a local name always wins over a same-named place in
another city. A start that can only be found far away is still usable,
but the read-back says how far ("The starting point, Zilker Park, is
about 1,500 miles from where you are") and needs Confirm anyway. With no
GPS fix, Pharos says it could not check that the place is the one near
you. The Search boxes rank the same way and show each result's distance.

## While walking

- **Where am I?** speaks three distinct distances: the next beacon
  (steering), the next named stop, and the destination (or back to the
  start) with an estimated time.
- Reaching a named stop ("a water fountain", "Bethesda Fountain") is
  announced with what comes next and how far.
- Off route is called out after two GPS fixes more than ~40 ft from the
  path. With **Auto re-route** on (default), continuing off route for a
  few more seconds re-plans from where you are through the remaining
  stops. **Re-route from here** does the same on demand.
- Mapped construction or a closed path on the route is announced about
  twelve seconds ahead with the re-route suggestion.
- Turn cues (Precise, the default): each beacon with a bend speaks three
  times. "Turn left in about 80 feet" on approach, "Left turn coming up"
  when you enter the beacon's outer radius, and "Turn left now. Beacon 4
  of 12" when the inner radius or your position along the route confirms
  it. If the inner radius is missed, leaving the outer radius on the
  outgoing path confirms the turn. Standard mode keeps the old single
  "Beacon N of M" at the outer radius.
- Band beacon sounds without a "behind" track (classic, ping, signal) now
  fade when the beacon is behind you, so front and back no longer sound
  the same in one ear.
- On a loop, "arrived" is only spoken after you have walked at least half
  of the route and are back near the start along the path, so standing
  at the start no longer ends the walk instantly.
