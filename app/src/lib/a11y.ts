/**
 * Accessibility helpers: speech synthesis, haptics, wake lock, and a shared
 * polite-live-region writable store.
 *
 * Why this exists:
 *   - Users won't be looking at the screen. Every state change must surface
 *     via audio (SpeechSynthesis) and ideally haptics too.
 *   - VoiceOver/TalkBack also read aria-live regions, so we mirror what we
 *     speak into a Svelte store that the App component renders into a
 *     visually-hidden live region. That gives screen-reader users a
 *     verifiable trail and avoids double-speech: SpeechSynthesis is for the
 *     hands-free walker; aria-live is for the sighted/SR-reading reviewer.
 */

import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";
import { writable, type Writable } from "svelte/store";

import {
  nativeCancelSpeech,
  nativeSpeak,
  safeNativeSpeechAvailable,
  watchNativeSpeechState,
} from "./nativeSpeech";

export const liveAnnouncement: Writable<string> = writable("");

// Native TTS (AVSpeechSynthesizer) survives the screen locking; WebKit
// speechSynthesis doesn't. Probe once at module load; until/unless the
// probe succeeds every call falls through to speechSynthesis, so web and
// Android behave exactly as before. `nativeSpeaking` mirrors the
// synthesizer's delegate events so "is speech in flight?" stays a cheap
// synchronous check (guidance uses it every scan cycle).
let nativeTts = false;
let nativeSpeaking = false;
void (async () => {
  nativeTts = await safeNativeSpeechAvailable();
  if (nativeTts) {
    void watchNativeSpeechState((s) => { nativeSpeaking = s; });
  }
})();

/** True while an utterance is (probably) in flight, whichever engine owns
 *  speech. Synchronous on purpose — callers poll it in tight loops. */
export function isSpeechActiveNow(): boolean {
  if (nativeTts) return nativeSpeaking;
  if (typeof speechSynthesis === "undefined") return false;
  return speechSynthesis.speaking || speechSynthesis.pending;
}

let lastSpoken = "";
let lastSpokenAt = 0;

// User-toggleable read-aloud (SpeechSynthesis). When off, announce() still
// updates the aria-live region -- so an active screen reader and the visual
// log keep working -- but the app stops speaking on its own. Persisted so the
// preference survives app restarts.
const SPEECH_ENABLED_KEY = "pharos.speechEnabled";

function readSpeechEnabledPref(): boolean {
  try {
    return localStorage.getItem(SPEECH_ENABLED_KEY) !== "false";
  } catch {
    return true;
  }
}

let speechEnabled = readSpeechEnabledPref();

/** Whether the app's own read-aloud (SpeechSynthesis) is currently enabled. */
export function isSpeechEnabled(): boolean {
  return speechEnabled;
}

/** Enable/disable the app's read-aloud. Persists the choice and, when turning
 *  off, cancels anything already being spoken. */
export function setSpeechEnabled(enabled: boolean): void {
  speechEnabled = enabled;
  try {
    localStorage.setItem(SPEECH_ENABLED_KEY, String(enabled));
  } catch {
    /* storage unavailable; setting is in-memory only this session */
  }
  if (!enabled) cancelSpeech();
}

/** Stop whatever is being spoken right now, on whichever engine owns it.
 *  (Used when read-aloud is toggled off and before the mic listens, so
 *  the recognizer doesn't transcribe the app's own voice.) */
export function cancelSpeech(): void {
  if (nativeTts) nativeCancelSpeech();
  if (typeof speechSynthesis !== "undefined") {
    try { speechSynthesis.cancel(); } catch { /* ok */ }
  }
}

export interface SpeakOptions {
  /** Drop the message if it's the same as the last one within `dedupeMs`. */
  dedupeMs?: number;
  /** Cancel any in-progress utterance first. */
  interrupt?: boolean;
  /** Skip the SpeechSynthesis call but still update the aria-live region. */
  silent?: boolean;
}

/** What the announce tap sees for each message that passed dedupe. */
export interface AnnounceTapInfo {
  /** False when only the aria-live region is updated (silent, or
   *  read-aloud off). */
  spoken: boolean;
  interrupt: boolean;
}

let announceTap: ((message: string, info: AnnounceTapInfo) => void) | null = null;

/** Observe every message announce() lets through (after dedupe). Test mode
 *  uses it to log each spoken text as a `speech` event; pass null to stop.
 *  One listener only: the recorder is the sole user. */
export function setAnnounceTap(
  fn: ((message: string, info: AnnounceTapInfo) => void) | null,
): void {
  announceTap = fn;
}

export function announce(message: string, opts: SpeakOptions = {}): void {
  const dedupeMs = opts.dedupeMs ?? 2000;
  const now = Date.now();
  if (message === lastSpoken && now - lastSpokenAt < dedupeMs) return;
  lastSpoken = message;
  lastSpokenAt = now;
  if (announceTap) {
    try {
      announceTap(message, {
        spoken: !opts.silent && speechEnabled,
        interrupt: !!opts.interrupt,
      });
    } catch { /* a logging failure must never block speech */ }
  }

  // Update the aria-live region (screen readers pick this up).
  liveAnnouncement.set("");
  // Force the store to fire even if the next set is to the same value.
  queueMicrotask(() => liveAnnouncement.set(message));

  if (opts.silent || !speechEnabled) return;
  if (nativeTts) {
    // Native path: keeps speaking with the screen off / app backgrounded.
    nativeSpeaking = true; // optimistic; delegate events take over
    void nativeSpeak(message, opts.interrupt ?? false).then((ok) => {
      if (!ok) nativeSpeaking = false;
    });
    return;
  }
  if (typeof speechSynthesis === "undefined") return;
  try {
    if (opts.interrupt) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(message);
    u.rate = 1.05;
    u.pitch = 1.0;
    u.volume = 1.0;
    speechSynthesis.speak(u);
  } catch {
    // SpeechSynthesis isn't critical -- aria-live carries the message too.
  }
}

/**
 * Resolve once the current utterance has finished speaking (or right
 * away when speech is off / unavailable). Lets long announcements — the
 * scene description is a full paragraph — finish before another system
 * (OpenPath guidance speaks with `interrupt: true`) is allowed to talk
 * over them. Poll-based: utterance `end` events are unreliable across
 * WebKit versions. `maxMs` bounds a stuck `speaking` flag.
 */
export function waitForSpeechEnd(maxMs = 30_000): Promise<void> {
  if (!speechEnabled ||
      (!nativeTts && typeof speechSynthesis === "undefined")) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const t0 = Date.now();
    // iOS TTS can take well over 300 ms to actually BEGIN speaking a
    // queued utterance. A single "is it speaking?" check that early sees
    // silence, concludes the speech already ended, and lets guidance
    // resume mid-description. So: wait for speech to START (speaking or
    // pending) within a startup grace window, and only then wait for it
    // to end. If nothing ever starts (speech muted), the grace expires.
    const STARTUP_GRACE_MS = 2_500;
    let started = false;
    const poll = () => {
      const active = isSpeechActiveNow();
      if (active) started = true;
      const elapsed = Date.now() - t0;
      if (elapsed > maxMs) return resolve();
      if (started && !active) return resolve();
      if (!started && elapsed > STARTUP_GRACE_MS) return resolve();
      setTimeout(poll, 200);
    };
    setTimeout(poll, 100);
  });
}

/*
 * Haptics go through @capacitor/haptics only. Its web implementation already
 * calls navigator.vibrate (correctly bound) where the browser has it, so do
 * not add a second navigator.vibrate "fallback" after it: in Chrome a second
 * call replaces the pattern already playing, and iOS WebKit has no vibrate at
 * all. An earlier fallback here called vibrate detached from navigator, threw
 * "Illegal invocation" on every cue in Chrome and never buzzed anywhere
 * (removed 2026-12-13).
 */
export async function tickHaptic(): Promise<void> {
  try { await Haptics.impact({ style: ImpactStyle.Light }); } catch { /* no haptics on this platform */ }
}

/**
 * "You're pointed at the beacon" confirmation: a single light click, fired
 * on entering the aligned cone and repeated slowly while the facing holds
 * (see Navigate's maintainAlignedHaptic). Deliberately the gentlest signal
 * in the vocabulary — it fires often, and it confirms rather than alerts —
 * so it must never be confusable with the obstacle ramp (escalating
 * single impacts) or the crossing double-heavy.
 */
export async function alignedHaptic(): Promise<void> {
  try { await Haptics.impact({ style: ImpactStyle.Light }); } catch { /* no haptics on this platform */ }
}

/**
 * Proximity ramp for the obstacle channel (the "sound + haptics" guidance
 * variant): impact strength scales with the obstacle's distance bucket
 * (0 = closest, see pathScout.distBucket). Single impacts, so the pattern
 * never collides with the double-heavy crossing signature.
 */
export async function obstacleHaptic(bucket: number): Promise<void> {
  const style =
    bucket <= 0 ? ImpactStyle.Heavy :
    bucket === 1 ? ImpactStyle.Medium :
    ImpactStyle.Light;
  try { await Haptics.impact({ style }); } catch { /* no haptics on this platform */ }
}

export async function arrivalHaptic(): Promise<void> {
  try { await Haptics.impact({ style: ImpactStyle.Medium }); } catch { /* no haptics on this platform */ }
}

export async function crossingHaptic(): Promise<void> {
  // Two heavy taps, then a short pause: distinctly different from the
  // single "you've arrived at a beacon" medium impact.
  try {
    await Haptics.impact({ style: ImpactStyle.Heavy });
    await new Promise((r) => setTimeout(r, 120));
    await Haptics.impact({ style: ImpactStyle.Heavy });
  } catch { /* */ }
}

export async function finalHaptic(): Promise<void> {
  try {
    await Haptics.notification({ type: NotificationType.Success });
  } catch { /* */ }
}

// --------------------------------------------------------------------------- //
// Wake lock (keep screen on so OS doesn't suspend timers / audio context)
// --------------------------------------------------------------------------- //

let wakeLock: WakeLockSentinel | null = null;

export async function acquireWakeLock(): Promise<void> {
  if (wakeLock) return;
  const wl = (navigator as unknown as { wakeLock?: WakeLock }).wakeLock;
  if (!wl) return;
  try {
    wakeLock = await wl.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch {
    /* user denied or unsupported; not fatal */
  }
}

export async function releaseWakeLock(): Promise<void> {
  if (!wakeLock) return;
  try { await wakeLock.release(); } catch { /* */ }
  wakeLock = null;
}

// Re-acquire wake lock when the page comes back to the foreground
// (browsers drop it on visibilitychange -> hidden).
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !wakeLock) {
      void acquireWakeLock();
    }
  });
}
