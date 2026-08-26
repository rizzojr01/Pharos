# Soundscape beacon audio

WAV loops from Microsoft Soundscape (continued by the Soundscape Community
project), `apps/ios/GuideDogs/Assets/Sounds/Beacons`, MIT-licensed:
https://github.com/soundscape-community/soundscape

Each beacon set encodes heading alignment as discrete BAND tracks that the
engine crossfades between (all tracks in a set are equal-length,
phase-locked loops):

- `aplus.wav`  — dead-on alignment ("A+": the melody plus a confirmation ding)
- `a.wav`      — on-axis ("A")
- `b.wav`      — wide off-axis ("B"; only some sets have it)
- `behind.wav` — beacon behind the user (only some sets have it)

Missing bands fall back to the nearest wider band (see `bandForOffDeg` /
`resolveBand` in `src/lib/audio.ts`). Normalized names here map to the
originals: classic = Classic_{OnAxis,OffAxis}, mallet = Mallet_{A+,A,Behind},
new = Current_{A+,A,B,Behind}, ping = Ping_{A+,A,B},
signal = Signal_{A+,A}.

`route/start.wav` and `route/end.wav` are Soundscape's Route_Start /
Route_End one-shots, played at trip start and final arrival.

The remaining sets in the source zip (Drop, Flare, Shimmer, Tactile, the
Slow variants, Proximity_*) were deliberately not bundled — add a folder +
a `BAND_SOUNDS` entry in `src/lib/audio.ts` to enable one.
