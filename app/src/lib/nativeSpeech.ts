/**
 * Native TTS wrapper (AVSpeechSynthesizer via the NativeSpeech plugin in
 * BackgroundNav.swift).
 *
 * Why: WebKit speechSynthesis lives and dies with the webview's visible
 * lifecycle — lock the screen and callouts fall silent. The native
 * synthesizer speaks on a .playback audio session, which (with the `audio`
 * background mode) keeps talking with the screen off or the app
 * backgrounded during navigation.
 *
 * Same degrade-gracefully contract as the other plugin wrappers: on web /
 * Android the probe resolves false and a11y.ts keeps using
 * speechSynthesis.
 */

import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface NativeSpeechPlugin {
  available(): Promise<{ available: boolean }>;
  speak(opts: { text: string; interrupt?: boolean }): Promise<void>;
  cancel(): Promise<void>;
  isSpeaking(): Promise<{ speaking: boolean }>;
  addListener(
    event: "speechState",
    cb: (data: { speaking: boolean }) => void,
  ): Promise<PluginListenerHandle>;
}

const Native = registerPlugin<NativeSpeechPlugin>("NativeSpeech");

export async function safeNativeSpeechAvailable(): Promise<boolean> {
  try {
    const r = await Native.available();
    return !!r.available;
  } catch {
    return false;
  }
}

/** Queue an utterance. Resolves true once enqueued natively, false when
 *  the call failed (callers use this to unwind optimistic state). */
export async function nativeSpeak(
  text: string, interrupt: boolean,
): Promise<boolean> {
  try {
    await Native.speak({ text, interrupt });
    return true;
  } catch {
    // Speech is non-critical; aria-live carries the message too.
    return false;
  }
}

export function nativeCancelSpeech(): void {
  void Native.cancel().catch(() => { /* ok */ });
}

export async function nativeIsSpeaking(): Promise<boolean> {
  try {
    return (await Native.isSpeaking()).speaking;
  } catch {
    return false;
  }
}

export async function watchNativeSpeechState(
  cb: (speaking: boolean) => void,
): Promise<PluginListenerHandle | null> {
  try {
    return await Native.addListener("speechState", (d) => cb(d.speaking));
  } catch {
    return null;
  }
}
