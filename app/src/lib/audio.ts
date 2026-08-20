/**
 * Spatial audio guidance engine.
 *
 *     [ToneBuffer] -> [Source] -> [Panner] -> [DistGain] -> [AccGain] -> [Gate] -> [Master] -> dest
 *                        ^           ^           ^            ^           ^
 *                        |           |           |            |           |
 *                  pitch = align   lateral    distance    GPS-accuracy  pulse rate
 *                  (playbackRate)   cue      attenuation   confidence   (user setting)
 *
 * Two panner implementations are runtime-swappable for A/B testing:
 *
 *   - "stereo" (default): StereoPannerNode. Hard left/right pan via
 *     constant-power pan law. Audible on phone speakers and headphones,
 *     no inter-aural cues so front/back are disambiguated only by the
 *     alignment-driven gate gain (loud = facing it, quiet = behind).
 *
 *   - "hrtf": PannerNode with panningModel = "HRTF". Full 3D binaural
 *     spatialization via head-related transfer function; positions the
 *     beacon in space and rotates the listener with the user's heading.
 *     Subtle on phone speakers (inter-aural delay needs >~12 cm spacing
 *     to register), more present on headphones. Front/back disambiguated
 *     by HRTF spectral cues.
 *
 * Distance attenuation is always done by the dedicated DistGain stage so
 * the two modes are otherwise apples-to-apples.
 *
 * All numeric updates are smoothed with `setTargetAtTime` over ~150 ms so
 * frequent location/heading ticks don't pop or zip.
 *
 * ALIGNMENT is encoded as PITCH (the looping beacon's playbackRate): facing
 * the beacon plays it up ~an octave, facing away drops it down. This is the
 * primary "am I pointed at it?" cue and also disambiguates front/back (which
 * the stereo pan axis collapses). Pitch is fully decoupled from the pulse
 * rate below.
 *
 * Two modes (both carry alignment via pitch):
 *   - "continuous" (default): always-on, unbroken tone.
 *   - "rhythmic"  : tone gated into pulses at a USER-CHOSEN rate (a
 *                   listenability preference), independent of alignment.
 *
 * OBSTACLE CHANNEL: a second, independent spatialized source — a low
 * rough buzz — that plays FROM the obstacle's world position while
 * OpenPath sees something solid in the walker's path. It shares the
 * listener (heading rotation) with the beacon but has its own panner and
 * gain, so the beacon's alignment pitch and pulse gating never touch it:
 *
 *     [BuzzBuffer] -> [ObstSource] -> [ObstPanner] -> [ObstGain] -> [Master]
 *
 * The obstacle is WORLD-ANCHORED: setObstacle() takes a compass bearing
 * + distance, and each pose tick re-derives the relative direction from
 * the current heading. Camera detections vanish the moment the user
 * turns (the obstacle leaves the field of view), so the anchor is held
 * for OBSTACLE_HOLD_MS after the last sighting and then fades out —
 * turning away moves the buzz aside in auditory space instead of
 * cutting it dead, which is exactly the cue the walker needs.
 * Proximity drives loudness and a slight pitch rise (urgency); GPS
 * accuracy does NOT attenuate it (the camera, not the GPS, saw it).
 */

import { registerPlugin } from "@capacitor/core";

import type { LonLat } from "./beacon";
import { bearingDeg } from "./beacon";

// Native engine (BeaconAudio.swift): the same graph on AVAudioEngine.
// iOS interrupts the webview's AudioContext the moment the screen locks,
// so on-device the AudioEngine class below acts as a thin controller that
// computes pan/pitch/gain values and forwards them to the native plugin;
// the Web Audio path remains the full implementation for web/Android.
interface BeaconAudioNative {
  available(): Promise<{ available: boolean }>;
  configure(opts: {
    mode: AudioMode; panMode: PanMode; beaconSound: BeaconSound;
    masterGain: number; pulseHz: number;
  }): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  setPose(opts: {
    eastM: number; northM: number; headingDeg: number;
    pitchRate: number; distGain: number;
  }): Promise<void>;
  setAccuracyGain(opts: { gain: number }): Promise<void>;
  setMode(opts: { mode: AudioMode }): Promise<void>;
  setPulseRate(opts: { hz: number }): Promise<void>;
  setBeaconSound(opts: { sound: BeaconSound }): Promise<void>;
  setPanMode(opts: { panMode: PanMode }): Promise<void>;
  setObstacle(opts: {
    eastM: number; northM: number; gain: number; rate: number;
  }): Promise<void>;
  clearObstacle(): Promise<void>;
  restoreSession(): Promise<void>;
  debugRoute(): Promise<{
    category: string; options: number; outputs: string; inputs: string;
  }>;
  playArrival(): Promise<void>;
  playFinal(): Promise<void>;
  playCrossing(): Promise<void>;
}

const NativeBeacon = registerPlugin<BeaconAudioNative>("BeaconAudio");

/**
 * Hand the shared iOS audio session back to playback after the speech
 * recognizer (route dictation) releases the mic. The recognizer leaves
 * the session in .playAndRecord + defaultToSpeaker — phone-speaker
 * routing, no Bluetooth A2DP — so until this runs, beacon audio and
 * callouts play from the phone even with glasses connected. No-op on
 * web/Android where the plugin is absent.
 */
export async function restoreAudioSessionAfterMic(): Promise<void> {
  try {
    await NativeBeacon.restoreSession();
  } catch {
    /* plugin absent (web/Android): nothing to restore */
  }
}

/** One-line human-readable dump of the live iOS audio session category
 *  and hardware route, for the on-screen routing debug readouts. Null on
 *  web/Android. */
export async function debugAudioRoute(): Promise<string | null> {
  try {
    const r = await NativeBeacon.debugRoute();
    const mic = r.inputs ? ` | mic ${r.inputs}` : "";
    return `${r.category} → ${r.outputs || "none"}${mic}`;
  } catch {
    return null;
  }
}

const SMOOTH_TC = 0.15;          // seconds, AudioParam setTargetAtTime time const

// Distance attenuation. Gentler than the previous HRTF panner's inverse
// model so a beacon 50-100 m away is still clearly audible.
const REF_DIST_M = 20;
const DIST_ROLLOFF = 0.3;
const DIST_GAIN_FLOOR = 0.4;

// Alignment -> pitch (playbackRate of the looping beacon buffer). Facing
// away plays it down, dead-on plays it up. ~0.8..1.6 spans roughly an
// octave: clearly perceptible without getting chipmunky. Decoupled from
// the pulse rate, which is a separate user listenability setting.
const PITCH_OFF_AXIS = 0.8;   // playbackRate at alignment 0 (facing away)
const PITCH_ON_AXIS = 1.6;    // playbackRate at alignment 1 (dead-on)

// Rhythmic-mode pulse rate: user-controlled, NOT tied to alignment. Clamped
// to a sane audible band. Slower = more listenable.
const PULSE_HZ_MIN = 0.5;     // 1 pulse / 2 s (slowest, most listenable)
const PULSE_HZ_MAX = 4.0;     // 4 pulses / s (fastest)
const DEFAULT_PULSE_HZ = 1.5;

/** Map alignment (0 = facing away, 1 = dead-on) to a playback-rate pitch. */
export function alignmentToPitch(alignment: number): number {
  const a = Math.max(0, Math.min(1, alignment));
  return PITCH_OFF_AXIS + (PITCH_ON_AXIS - PITCH_OFF_AXIS) * a;
}

// Obstacle channel. Proximity is the whole message: full level inside
// OBST_NEAR_FT, silent beyond OBST_FAR_FT (which doubles as the sonify
// cutoff — beyond it the detection is too far to be worth a sound).
// The buzz is deliberately quieter than the beacon at its loudest so the
// primary guidance always wins when both are close.
export const OBSTACLE_MAX_FT = 40;
const OBST_NEAR_FT = 8;
const OBSTACLE_LEVEL = 0.8;          // peak gain relative to the beacon path
const OBSTACLE_HOLD_MS = 3500;       // world-anchor persistence after last sighting
// Scans land every ~2 s, so a fast smoothing constant turns each new
// distance into an audible loudness STEP. ~0.8 s glides one scan's update
// into the next and the steps fuse into a continuous crescendo/decrescendo.
const OBSTACLE_GAIN_TC = 0.8;

/** Obstacle proximity -> gain [0..1]: 1 inside OBST_NEAR_FT, 0 at/past
 *  OBSTACLE_MAX_FT. Squared (perceptual) rather than linear so distant
 *  objects sit near the noise floor and loudness climbs steeply only as
 *  the object becomes actionable. */
export function obstacleDistToGain(distFt: number): number {
  if (!Number.isFinite(distFt) || distFt < 0) return 0;
  if (distFt <= OBST_NEAR_FT) return 1;
  if (distFt >= OBSTACLE_MAX_FT) return 0;
  const lin = (OBSTACLE_MAX_FT - distFt) / (OBSTACLE_MAX_FT - OBST_NEAR_FT);
  return lin * lin;
}

/** Obstacle proximity -> buzz playbackRate: a slight pitch rise as the
 *  object nears (urgency cue), small enough to never read as the beacon's
 *  alignment octave. */
export function obstacleRate(distFt: number): number {
  return 0.9 + 0.5 * obstacleDistToGain(distFt);
}

/** GPS accuracy (m) -> confidence gain [0..1]. Shared by both engines. */
export function accuracyToGain(accuracyM: number): number {
  if (!Number.isFinite(accuracyM) || accuracyM <= 0) return 0;
  if (accuracyM <= ACC_FULL_M) return 1;
  if (accuracyM >= ACC_MUTE_M) return 0;
  return (ACC_MUTE_M - accuracyM) / (ACC_MUTE_M - ACC_FULL_M);
}

/** Clamp a requested pulse rate (pulses/sec) to the supported band. */
export function clampPulseHz(hz: number): number {
  if (!Number.isFinite(hz)) return DEFAULT_PULSE_HZ;
  return Math.max(PULSE_HZ_MIN, Math.min(PULSE_HZ_MAX, hz));
}

// GPS-accuracy attenuation. <= ACC_FULL_M: full gain (GPS is roughly the
// arrival-radius scale, so audio cues are trustworthy). >= ACC_MUTE_M:
// silent (GPS noise dwarfs everything; the panner is just lying). Linear
// ramp in between.
const ACC_FULL_M = 10;
const ACC_MUTE_M = 40;

export type AudioMode = "continuous" | "rhythmic";
export type PanMode = "stereo" | "hrtf";

// The looping signal that gets spatialized into the beacon.
//
// HRTF localization works by frequency-dependent inter-aural cues
// (ITD/ILD/pinna spectral filtering); pure sines provide almost none
// of those cues. Broadband and transient-rich signals localize *much*
// more sharply, especially near the front-axis where ITD/ILD vanish.
// Open-ear hardware (e.g. Meta Ray-Bans) makes this gap worse because
// L<->R crosstalk smears whatever cues are there. Offering a choice
// lets users find what their ears + hardware actually decode best.
//
//   - "tone":  the original two-detuned-sines chorus + slow tremolo.
//              Familiar, lowest listening fatigue, but poor HRTF
//              resolution near 0 deg azimuth.
//   - "sonar": 2 pings/sec, each a 200 ms downward 1400 -> 700 Hz
//              sweep. The sweep gives broadband spectral content;
//              the sharp transient gives clean ITD cues. Classic
//              "submarine ping" -- famously easy to localize.
//   - "tick":  5 broadband-noise clicks/sec. Pure transient, full
//              spectrum -- best HRTF localization in the engine,
//              plus the lowest listening fatigue (audio is mostly
//              silence between clicks).
export type BeaconSound = "tone" | "sonar" | "tick";

export interface AudioEngineOptions {
  mode?: AudioMode;
  panMode?: PanMode;
  beaconSound?: BeaconSound;
  masterGain?: number;
  /** Rhythmic-mode pulse rate in pulses/sec (listenability preference). */
  pulseHz?: number;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private panner: StereoPannerNode | PannerNode | null = null;
  private distanceGain: GainNode | null = null;
  private accuracyGain: GainNode | null = null;
  private gate: GainNode | null = null;        // alignment / rhythm gate
  private toneSrc: AudioBufferSourceNode | null = null;
  private toneBuf: AudioBuffer | null = null;
  // Obstacle channel (independent source + panner + gain; see header).
  private obstacleSrc: AudioBufferSourceNode | null = null;
  private obstaclePanner: StereoPannerNode | PannerNode | null = null;
  private obstacleGain: GainNode | null = null;
  private obstacleBuf: AudioBuffer | null = null;
  private obstacle: {
    bearingDeg: number; distFt: number; lastSeenMs: number;
  } | null = null;
  private pingBuf: AudioBuffer | null = null;
  private finalBuf: AudioBuffer | null = null;
  private crossingBuf: AudioBuffer | null = null;

  private mode: AudioMode;
  private panMode: PanMode;
  private beaconSound: BeaconSound;
  // Confidence gain = GPS-accuracy factor x heading-trust factor, both
  // applied through the single accuracy gain stage (web) / native
  // setAccuracyGain (the native side needs no new API).
  private accFactor = 1;
  private headingFactor = 1;
  private gateMasterGain = 1;
  private pulseHz = DEFAULT_PULSE_HZ;   // user listenability setting
  private rhythmTimer: number | null = null;
  private alignment = 0;       // 0 = pointing wrong way, 1 = on-axis
  private lastPos: LonLat | null = null;
  private lastBeacon: LonLat | null = null;
  private lastHeading = 0;
  private running = false;
  /** True when the native AVAudioEngine owns playback (survives screen
   *  lock); the Web Audio graph below is then never built. */
  private native = false;

  constructor(opts: AudioEngineOptions = {}) {
    this.mode = opts.mode ?? "continuous";
    this.panMode = opts.panMode ?? "stereo";
    this.beaconSound = opts.beaconSound ?? "tone";
    this.gateMasterGain = opts.masterGain ?? 0.85;
    this.pulseHz = clampPulseHz(opts.pulseHz ?? DEFAULT_PULSE_HZ);
  }

  /** Lazy-initialize the AudioContext. MUST be called from a user gesture. */
  async init(): Promise<void> {
    if (this.ctx || this.native) return;
    // Prefer the native engine on device: web audio dies on screen lock.
    try {
      const probe = await NativeBeacon.available();
      if (probe.available) {
        await NativeBeacon.configure({
          mode: this.mode,
          panMode: this.panMode,
          beaconSound: this.beaconSound,
          masterGain: this.gateMasterGain,
          pulseHz: this.pulseHz,
        });
        this.native = true;
        return;
      }
    } catch {
      /* plugin absent (web/Android): fall through to Web Audio */
    }
    const Ctor: typeof AudioContext =
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext ?? window.AudioContext;
    this.ctx = new Ctor();
    if (this.ctx.state === "suspended") await this.ctx.resume();

    // Node graph: source -> stereo pan -> distance gain -> gate -> master -> dest
    this.master = this.ctx.createGain();
    this.master.gain.value = this.gateMasterGain;
    this.master.connect(this.ctx.destination);

    this.gate = this.ctx.createGain();
    this.gate.gain.value = 0;        // start silent until start()
    this.gate.connect(this.master);

    this.accuracyGain = this.ctx.createGain();
    this.accuracyGain.gain.value = 1;
    this.accuracyGain.connect(this.gate);

    this.distanceGain = this.ctx.createGain();
    this.distanceGain.gain.value = 1;
    this.distanceGain.connect(this.accuracyGain);

    this.panner = this.createPanner(this.panMode);
    this.panner.connect(this.distanceGain);

    // Obstacle channel: its own panner + gain straight into master, so
    // neither the rhythm gate nor the distance/accuracy stages (both
    // beacon concerns) ever touch it.
    this.obstacleGain = this.ctx.createGain();
    this.obstacleGain.gain.value = 0;
    this.obstacleGain.connect(this.master);
    this.obstaclePanner = this.createPanner(this.panMode);
    this.obstaclePanner.connect(this.obstacleGain);

    // Synthesize buffers up front (cheap, all <1s).
    const sr = this.ctx.sampleRate;
    this.toneBuf = makeBeaconBuffer(sr, this.beaconSound);
    this.obstacleBuf = makeObstacleBuffer(sr);
    this.pingBuf = makePingBuffer(this.ctx, sr, [659.25, 830.61], 0.25);   // E5 + G#5 (arrival, ascending)
    this.finalBuf = makePingBuffer(this.ctx, sr, [523.25, 659.25, 783.99], 0.6); // C5 E5 G5 (final chord)
    // Crossing alert: A4 + A#4 (minor 2nd, deliberately dissonant) so
    // it doesn't blend in with the per-beacon arrival ping. Longer decay
    // (~0.5s) gives it a "warning" feel rather than a "you got there"
    // feel.
    this.crossingBuf = makePingBuffer(this.ctx, sr, [440.0, 466.16], 0.5);
  }

  /** Begin guidance audio. Call after init() + setBeacon() + setUserPose(). */
  start(): void {
    if (this.native) {
      if (this.running) return;
      this.running = true;
      void NativeBeacon.start().catch(() => { this.running = false; });
      return;
    }
    if (!this.ctx || !this.gate || !this.toneBuf || this.running) return;
    this.toneSrc = this.ctx.createBufferSource();
    this.toneSrc.buffer = this.toneBuf;
    this.toneSrc.loop = true;
    this.toneSrc.playbackRate.value = alignmentToPitch(this.alignment);
    if (!this.panner) return;
    this.toneSrc.connect(this.panner);
    this.toneSrc.start();
    this.running = true;
    this.applyAlignment(this.alignment);
  }

  /** Update the user's GPS position and compass heading (deg from north). */
  setUserPose(userPos: LonLat, beaconPos: LonLat, headingDeg: number): void {
    if (!this.native && (!this.ctx || !this.panner || !this.distanceGain)) return;

    this.lastPos = userPos;
    this.lastBeacon = beaconPos;
    this.lastHeading = headingDeg;

    // Off-axis angle in radians: 0 = beacon dead ahead, +pi/2 = beacon
    // directly to the user's right, -pi/2 = directly to the left, +/-pi
    // = directly behind.
    const beaconBearing = bearingDeg(userPos, beaconPos);
    const off = ((beaconBearing - headingDeg + 540) % 360) - 180;
    const offRad = (off * Math.PI) / 180;

    const lat0 = (userPos[1] * Math.PI) / 180;
    const eastM =
      ((beaconPos[0] - userPos[0]) * Math.PI / 180) * 6_378_137 * Math.cos(lat0);
    const northM = ((beaconPos[1] - userPos[1]) * Math.PI / 180) * 6_378_137;

    // Distance attenuation: gentle inverse curve so a 50-100 m beacon
    // stays clearly audible; floors out past ~300 m.
    const distM = Math.hypot(eastM, northM);
    const dGain = Math.max(
      DIST_GAIN_FLOOR,
      REF_DIST_M / (REF_DIST_M + DIST_ROLLOFF * Math.max(0, distM - REF_DIST_M)),
    );

    // Alignment in [0, 1]: 1 = facing the beacon, 0 = facing exactly
    // away. Drives the beacon PITCH (higher = on-target) in both modes.
    this.alignment = Math.max(0, Math.cos(offRad));

    // Obstacle world-anchor upkeep: expire a stale sighting, or re-derive
    // its relative direction from the heading we just stored.
    this.tickObstacle();

    if (this.native) {
      // Native engine: ship the computed control values; spatialization
      // (equal-power pan or HRTF per panMode) happens in AVAudioEngine.
      void NativeBeacon.setPose({
        eastM, northM, headingDeg,
        pitchRate: alignmentToPitch(this.alignment),
        distGain: dGain,
      }).catch(() => { /* non-critical */ });
      return;
    }
    if (!this.ctx || !this.panner || !this.distanceGain) return;
    const t = this.ctx.currentTime;

    if (this.panner instanceof StereoPannerNode) {
      // Stereo pan: sin(off) maps front/back to 0 and the sides to +/-1.
      // Front and back collide on the pan axis but the alignment-driven
      // gate gain (cos(off), below) disambiguates them by volume.
      setSmooth(this.panner.pan, Math.sin(offRad), t);
    } else {
      // HRTF: place beacon in 3D listener space, rotate listener with
      // user's heading. Distance attenuation is handled by distanceGain
      // (the panner has rolloffFactor = 0).
      const hrtf = this.panner;
      setSmooth(hrtf.positionX, eastM, t);
      setSmooth(hrtf.positionY, 0, t);
      setSmooth(hrtf.positionZ, -northM, t);

      const headingRad = (headingDeg * Math.PI) / 180;
      const fx = Math.sin(headingRad);
      const fz = -Math.cos(headingRad);
      const lis = this.ctx.listener;
      if ("forwardX" in lis) {
        setSmooth(lis.positionX, 0, t);
        setSmooth(lis.positionY, 0, t);
        setSmooth(lis.positionZ, 0, t);
        setSmooth(lis.forwardX, fx, t);
        setSmooth(lis.forwardY, 0, t);
        setSmooth(lis.forwardZ, fz, t);
        setSmooth(lis.upX, 0, t);
        setSmooth(lis.upY, 1, t);
        setSmooth(lis.upZ, 0, t);
      } else {
        const legacy = lis as unknown as {
          setPosition: (x: number, y: number, z: number) => void;
          setOrientation: (
            fx: number, fy: number, fz: number,
            ux: number, uy: number, uz: number,
          ) => void;
        };
        legacy.setPosition(0, 0, 0);
        legacy.setOrientation(fx, 0, fz, 0, 1, 0);
      }
    }

    setSmooth(this.distanceGain.gain, dGain, t);
    this.applyAlignment(this.alignment);
  }

  /** Switch between continuous and rhythmic guidance. */
  setMode(mode: AudioMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (this.native) {
      void NativeBeacon.setMode({ mode }).catch(() => { /* ok */ });
      return;
    }
    this.stopRhythmScheduler();
    this.applyAlignment(this.alignment);
  }

  /**
   * Set the rhythmic-mode pulse rate (pulses/sec). A user listenability
   * preference, fully decoupled from alignment; slower is more listenable.
   * Clamped to the supported band. Restarts the scheduler so the new rate
   * is heard immediately.
   */
  setPulseRate(hz: number): void {
    this.pulseHz = clampPulseHz(hz);
    if (this.native) {
      // Native bakes pulses into the loop buffer (quantized to 0.5 Hz
      // steps; the slider already moves in 0.5 steps).
      void NativeBeacon.setPulseRate({ hz: this.pulseHz }).catch(() => { /* ok */ });
      return;
    }
    if (this.running && this.mode === "rhythmic") {
      this.stopRhythmScheduler();
      this.ensureRhythmScheduler();
    }
  }

  /**
   * Switch the looping beacon signal. Re-synthesises the buffer and, if
   * already playing, replaces the running source (AudioBufferSourceNode
   * buffers are immutable after start()). The brief gap during the swap
   * is intentional UX feedback that the change took effect.
   */
  setBeaconSound(sound: BeaconSound): void {
    if (this.beaconSound === sound) return;
    this.beaconSound = sound;
    if (this.native) {
      void NativeBeacon.setBeaconSound({ sound }).catch(() => { /* ok */ });
      return;
    }
    if (!this.ctx) return;
    this.toneBuf = makeBeaconBuffer(this.ctx.sampleRate, sound);
    if (this.running && this.panner) {
      if (this.toneSrc) {
        try { this.toneSrc.stop(); } catch { /* already stopped */ }
        try { this.toneSrc.disconnect(); } catch { /* not connected */ }
        this.toneSrc = null;
      }
      this.toneSrc = this.ctx.createBufferSource();
      this.toneSrc.buffer = this.toneBuf;
      this.toneSrc.loop = true;
      this.toneSrc.playbackRate.value = alignmentToPitch(this.alignment);
      this.toneSrc.connect(this.panner);
      this.toneSrc.start();
    }
  }

  /** Switch between stereo and HRTF panning. Hot-swaps the panner node. */
  setPanMode(mode: PanMode): void {
    if (this.panMode === mode) return;
    this.panMode = mode;
    if (this.native) {
      void NativeBeacon.setPanMode({ panMode: mode }).catch(() => { /* ok */ });
      return;
    }
    if (!this.ctx || !this.distanceGain) return;

    if (this.toneSrc) {
      try { this.toneSrc.disconnect(); } catch { /* not connected */ }
    }
    if (this.panner) {
      try { this.panner.disconnect(); } catch { /* not connected */ }
    }
    this.panner = this.createPanner(mode);
    this.panner.connect(this.distanceGain);
    if (this.toneSrc && this.running) {
      this.toneSrc.connect(this.panner);
    }
    // Obstacle panner swaps in lockstep so both channels always use the
    // same spatialization model.
    if (this.obstacleGain) {
      if (this.obstacleSrc) {
        try { this.obstacleSrc.disconnect(); } catch { /* not connected */ }
      }
      if (this.obstaclePanner) {
        try { this.obstaclePanner.disconnect(); } catch { /* not connected */ }
      }
      this.obstaclePanner = this.createPanner(mode);
      this.obstaclePanner.connect(this.obstacleGain);
      if (this.obstacleSrc) this.obstacleSrc.connect(this.obstaclePanner);
      this.applyObstacle();
    }
    if (this.lastPos && this.lastBeacon) {
      this.setUserPose(this.lastPos, this.lastBeacon, this.lastHeading);
    }
  }

  private createPanner(mode: PanMode): StereoPannerNode | PannerNode {
    if (!this.ctx) throw new Error("AudioContext not initialised");
    if (mode === "hrtf") {
      const p = this.ctx.createPanner();
      p.panningModel = "HRTF";
      p.distanceModel = "inverse";
      p.refDistance = 1;
      p.rolloffFactor = 0;     // distance handled by distanceGain stage
      p.maxDistance = 10_000;
      return p;
    }
    const p = this.ctx.createStereoPanner();
    p.pan.value = 0;
    return p;
  }

  /** Play the per-beacon arrival chime. */
  playArrival(): void {
    if (this.native) { void NativeBeacon.playArrival().catch(() => { /* ok */ }); return; }
    this.playOneShot(this.pingBuf);
  }

  /** Play the final-destination chord. */
  playFinal(): void {
    if (this.native) { void NativeBeacon.playFinal().catch(() => { /* ok */ }); return; }
    this.playOneShot(this.finalBuf);
  }

  /** Play the crossing-warning chime. Always full volume (bypasses gate). */
  playCrossing(): void {
    if (this.native) { void NativeBeacon.playCrossing().catch(() => { /* ok */ }); return; }
    this.playOneShot(this.crossingBuf);
  }

  /**
   * Update GPS accuracy in metres. Drives a confidence gain stage:
   * full audio when the fix is tighter than ACC_FULL_M, ramping to silent
   * by ACC_MUTE_M. Pass +Infinity / NaN to fully mute.
   */
  setGpsAccuracy(accuracyM: number): void {
    this.accFactor = accuracyToGain(accuracyM);
    this.applyConfidenceGain();
  }

  /**
   * Heading-trust factor [0..1] multiplied into the same confidence gain
   * stage as GPS accuracy. Soundscape's "dim the beacon" behavior: when
   * no heading source is trustworthy (pocketed phone, standing still)
   * the beacon softens instead of confidently panning to a wrong facing;
   * full volume returns the moment a real source comes back.
   */
  setHeadingConfidence(gain: number): void {
    const g = Math.max(0, Math.min(1, Number.isFinite(gain) ? gain : 1));
    if (g === this.headingFactor) return;
    this.headingFactor = g;
    this.applyConfidenceGain();
  }

  private applyConfidenceGain(): void {
    const g = this.accFactor * this.headingFactor;
    if (this.native) {
      void NativeBeacon.setAccuracyGain({ gain: g }).catch(() => { /* ok */ });
      return;
    }
    if (!this.ctx || !this.accuracyGain) return;
    setSmooth(this.accuracyGain.gain, g, this.ctx.currentTime);
  }

  /**
   * Report a solid obstacle at a world compass bearing (deg from north)
   * and distance. Starts/refreshes the spatialized buzz at that world
   * position; the anchor persists OBSTACLE_HOLD_MS past the last report
   * (camera detections vanish the moment the user turns away), then
   * fades out. Call again each scan that still sees it.
   */
  setObstacle(bearingDeg: number, distFt: number): void {
    if (!this.running || !Number.isFinite(bearingDeg) || !Number.isFinite(distFt)) {
      return;
    }
    this.obstacle = { bearingDeg, distFt, lastSeenMs: Date.now() };
    if (this.native) {
      // Floor the range so a zero-distance detection can't collapse the
      // source onto the listener (undefined azimuth).
      const distM = Math.max(0.5, distFt * 0.3048);
      const b = (bearingDeg * Math.PI) / 180;
      void NativeBeacon.setObstacle({
        eastM: Math.sin(b) * distM,
        northM: Math.cos(b) * distM,
        gain: OBSTACLE_LEVEL * obstacleDistToGain(distFt),
        rate: obstacleRate(distFt),
      }).catch(() => { /* non-critical */ });
      return;
    }
    this.ensureObstacleSource();
    this.applyObstacle();
  }

  /** Drop the obstacle anchor and fade the buzz out. Idempotent. */
  clearObstacle(): void {
    if (!this.obstacle && !this.obstacleSrc) return;
    this.obstacle = null;
    if (this.native) {
      void NativeBeacon.clearObstacle().catch(() => { /* ok */ });
      return;
    }
    if (this.ctx && this.obstacleGain) {
      // Gentle decrescendo rather than a cut — the obstacle didn't
      // vanish, the walker moved past it / it aged out of the hold.
      setSmooth(this.obstacleGain.gain, 0, this.ctx.currentTime, 0.4);
    }
    // Let the fade (~3 time constants) finish before killing the source.
    const src = this.obstacleSrc;
    this.obstacleSrc = null;
    if (src) {
      window.setTimeout(() => {
        try { src.stop(); } catch { /* already stopped */ }
        try { src.disconnect(); } catch { /* not connected */ }
      }, 1500);
    }
  }

  /** Stop all sound and disconnect; safe to call repeatedly. */
  async stop(): Promise<void> {
    this.obstacle = null;
    if (this.native) {
      this.running = false;
      try { await NativeBeacon.stop(); } catch { /* ok */ }
      return;
    }
    this.stopRhythmScheduler();
    if (this.obstacleSrc) {
      try { this.obstacleSrc.stop(); } catch { /* already stopped */ }
      try { this.obstacleSrc.disconnect(); } catch { /* not connected */ }
      this.obstacleSrc = null;
    }
    if (this.obstacleGain && this.ctx) {
      const t = this.ctx.currentTime;
      this.obstacleGain.gain.cancelScheduledValues(t);
      this.obstacleGain.gain.setValueAtTime(0, t);
    }
    if (this.toneSrc) {
      try { this.toneSrc.stop(); } catch { /* already stopped */ }
      this.toneSrc.disconnect();
      this.toneSrc = null;
    }
    if (this.gate && this.ctx) {
      const t = this.ctx.currentTime;
      this.gate.gain.cancelScheduledValues(t);
      this.gate.gain.setValueAtTime(0, t);
    }
    this.running = false;
    if (this.ctx) {
      try { await this.ctx.suspend(); } catch { /* ok */ }
    }
  }

  // ----------------------------------------------------------------------- //

  /** Per-pose upkeep of the obstacle anchor: expire it after the hold
   *  window, otherwise re-derive the relative direction from the heading
   *  stored by setUserPose. Runs for both native and web engines. */
  private tickObstacle(): void {
    const o = this.obstacle;
    if (!o) return;
    if (Date.now() - o.lastSeenMs > OBSTACLE_HOLD_MS) {
      this.clearObstacle();
      return;
    }
    // Native and web-HRTF anchor the source in world coordinates, so the
    // listener rotation shipped with the beacon pose already moves it;
    // only web-stereo needs its pan recomputed against the new heading.
    if (!this.native) this.applyObstacle();
  }

  private ensureObstacleSource(): void {
    if (this.obstacleSrc || !this.ctx || !this.obstacleBuf || !this.obstaclePanner) {
      return;
    }
    this.obstacleSrc = this.ctx.createBufferSource();
    this.obstacleSrc.buffer = this.obstacleBuf;
    this.obstacleSrc.loop = true;
    this.obstacleSrc.connect(this.obstaclePanner);
    this.obstacleSrc.start();
  }

  private applyObstacle(): void {
    const o = this.obstacle;
    if (!o || !this.ctx || !this.obstacleGain || !this.obstaclePanner) return;
    const t = this.ctx.currentTime;
    const distM = Math.max(0.5, o.distFt * 0.3048);
    const bRad = (o.bearingDeg * Math.PI) / 180;

    if (this.obstaclePanner instanceof StereoPannerNode) {
      const rel = (((o.bearingDeg - this.lastHeading) % 360) + 540) % 360 - 180;
      setSmooth(this.obstaclePanner.pan, Math.sin((rel * Math.PI) / 180), t);
    } else {
      // World-frame position; the shared listener orientation (set by the
      // beacon pose updates) handles the rotation.
      const p = this.obstaclePanner;
      setSmooth(p.positionX, Math.sin(bRad) * distM, t);
      setSmooth(p.positionY, 0, t);
      setSmooth(p.positionZ, -Math.cos(bRad) * distM, t);
    }
    setSmooth(this.obstacleGain.gain, OBSTACLE_LEVEL * obstacleDistToGain(o.distFt),
              t, OBSTACLE_GAIN_TC);
    if (this.obstacleSrc) {
      setSmooth(this.obstacleSrc.playbackRate, obstacleRate(o.distFt), t, OBSTACLE_GAIN_TC);
    }
  }

  private applyAlignment(a: number): void {
    if (!this.gate || !this.ctx || !this.running) return;
    const t = this.ctx.currentTime;

    // Alignment is carried by PITCH in both modes: higher = more on-target.
    if (this.toneSrc) {
      setSmooth(this.toneSrc.playbackRate, alignmentToPitch(a), t);
    }

    if (this.mode === "continuous") {
      // Steady, unbroken tone. Loudness is left to the distance / GPS-accuracy
      // stages; alignment is entirely in the pitch above.
      this.stopRhythmScheduler();
      setSmooth(this.gate.gain, 1, t, SMOOTH_TC);
    } else {
      // Rhythmic: pulse at the user's chosen rate, regardless of alignment.
      this.ensureRhythmScheduler();
    }
  }

  private ensureRhythmScheduler(): void {
    if (this.rhythmTimer != null || !this.ctx || !this.gate) return;
    const tick = () => {
      if (!this.ctx || !this.gate || !this.running || this.mode !== "rhythmic") {
        return;
      }
      // Pulse period is the user's listenability setting -- constant, and
      // independent of alignment (that's carried by pitch). Read pulseHz each
      // tick so a live slider change is picked up on the next pulse.
      const period = 1 / this.pulseHz;              // seconds
      const pulse = Math.min(0.15, period * 0.4);   // on-time
      const t0 = this.ctx.currentTime + 0.01;
      const g = this.gate.gain;
      g.cancelScheduledValues(t0);
      g.setValueAtTime(0, t0);
      g.linearRampToValueAtTime(1, t0 + 0.015);
      g.setValueAtTime(1, t0 + pulse);
      g.exponentialRampToValueAtTime(0.0001, t0 + pulse + 0.05);
      this.rhythmTimer = window.setTimeout(tick, period * 1000);
    };
    tick();
  }

  private stopRhythmScheduler(): void {
    if (this.rhythmTimer != null) {
      window.clearTimeout(this.rhythmTimer);
      this.rhythmTimer = null;
    }
  }

  private playOneShot(buf: AudioBuffer | null): void {
    if (!this.ctx || !this.master || !buf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.master);
    src.start();
  }
}

// --------------------------------------------------------------------------- //
// Helpers
// --------------------------------------------------------------------------- //

function setSmooth(
  param: AudioParam,
  value: number,
  now: number,
  tc: number = SMOOTH_TC,
): void {
  // setTargetAtTime never overshoots and clamps audio glitches; we use it
  // for *every* numeric update so frequent ticks (~4 Hz GPS / ~30 Hz heading)
  // don't produce zipper noise on parameter changes.
  param.setTargetAtTime(value, now, tc);
}

function makeBeaconBuffer(sr: number, sound: BeaconSound): AudioBuffer {
  switch (sound) {
    case "sonar": return makeSonarBuffer(sr);
    case "tick":  return makeTickBuffer(sr);
    case "tone":  return makeToneBuffer(sr);
  }
}

function makeToneBuffer(sr: number): AudioBuffer {
  // 2-second loop: two detuned partials (440 Hz + 442 Hz) plus a slow tremolo
  // at 3 Hz. The detuning gives a subtle, non-headache-inducing chorus; the
  // tremolo provides a slow rhythmic anchor that makes "is the audio
  // moving across my head?" easy to detect.
  const dur = 2.0;
  const n = Math.floor(dur * sr);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
  const data = buf.getChannelData(0);
  const f1 = 2 * Math.PI * 440;
  const f2 = 2 * Math.PI * 442;
  const fT = 2 * Math.PI * 3;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tremolo = 0.7 + 0.3 * Math.sin(fT * t);
    const sample =
      0.5 * Math.sin(f1 * t) + 0.5 * Math.sin(f2 * t);
    data[i] = 0.4 * tremolo * sample;
  }
  return buf;
}

function makeSonarBuffer(sr: number): AudioBuffer {
  // 2-second loop with 4 pings (one every 500 ms). Each ping is a 200 ms
  // linear downward sweep 1400 -> 700 Hz with a fast 8 ms attack and a
  // ~70 ms exponential decay. The sweep covers an octave of bandwidth so
  // the brain hears the entire HRTF response as a glissando, dramatically
  // sharpening azimuth perception near the front-axis where pure tones
  // collapse. The hard onset gives clean ITD cues.
  const dur = 2.0;
  const n = Math.floor(dur * sr);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
  const data = buf.getChannelData(0);
  const pingPeriod = 0.5;
  const pingDur = 0.20;
  const f0 = 1400, f1 = 700;
  const attack = 0.008;
  const decayTC = 0.07;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tInPing = t % pingPeriod;
    if (tInPing >= pingDur) continue;
    // phase(t) = 2*pi * integral of f(tau) dtau, with f linear in tau.
    const phase =
      2 * Math.PI *
      (f0 * tInPing + (f1 - f0) * tInPing * tInPing / (2 * pingDur));
    const env = tInPing < attack
      ? tInPing / attack
      : Math.exp(-(tInPing - attack) / decayTC);
    data[i] = 0.5 * env * Math.sin(phase);
  }
  return buf;
}

function makeTickBuffer(sr: number): AudioBuffer {
  // 2-second loop with 10 broadband-noise ticks (one every 200 ms). Each
  // tick is a 15 ms white-noise burst with a ~1.5 ms linear attack and a
  // ~4 ms exponential decay. Pure transient, full spectrum -- HRTF gets
  // every bit of inter-aural and pinna-spectral cue available, and the
  // brain has 100M years of practice localising clicks (footsteps,
  // snapping twigs). Best center-axis discrimination of the three sounds.
  const dur = 2.0;
  const n = Math.floor(dur * sr);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
  const data = buf.getChannelData(0);
  const tickPeriod = 0.20;
  const tickDur = 0.015;
  const attack = 0.0015;
  const decayTC = 0.004;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const tInTick = t % tickPeriod;
    if (tInTick >= tickDur) continue;
    const env = tInTick < attack
      ? tInTick / attack
      : Math.exp(-(tInTick - attack) / decayTC);
    data[i] = 0.55 * env * (Math.random() * 2 - 1);
  }
  return buf;
}

function makeObstacleBuffer(sr: number): AudioBuffer {
  // 2-second loop: a low rough buzz. Fundamental at 130 Hz with two
  // harmonics, amplitude-modulated at 28 Hz — the AM lands in the
  // "roughness" band of hearing (~20-70 Hz), which reads as harsh and
  // attention-grabbing at any volume. Spectrally well below the beacon
  // sounds (tone 440 Hz, sonar 700-1400 Hz, tick broadband clicks) so
  // the two never mask each other. All component frequencies are
  // integer multiples of 0.5 Hz, so the 2 s loop closes without a click.
  const dur = 2.0;
  const n = Math.floor(dur * sr);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
  const data = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const rough = 0.55 + 0.45 * Math.sin(2 * Math.PI * 28 * t);
    const s =
      0.5 * Math.sin(2 * Math.PI * 130 * t) +
      0.3 * Math.sin(2 * Math.PI * 260 * t) +
      0.2 * Math.sin(2 * Math.PI * 390 * t);
    data[i] = 0.5 * rough * s;
  }
  return buf;
}

function makePingBuffer(
  _ctx: AudioContext,
  sr: number,
  freqs: number[],
  decaySec: number,
): AudioBuffer {
  const n = Math.floor(decaySec * sr);
  const buf = new AudioBuffer({ numberOfChannels: 1, length: n, sampleRate: sr });
  const data = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    // Fast attack (~5ms), exponential decay over `decaySec`.
    const env = (1 - Math.exp(-t / 0.005)) * Math.exp(-t / (decaySec / 4));
    let sample = 0;
    for (const f of freqs) sample += Math.sin(2 * Math.PI * f * t);
    data[i] = (0.5 / freqs.length) * env * sample;
  }
  return buf;
}
