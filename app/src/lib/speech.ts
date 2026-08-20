/**
 * Push-to-talk speech recognition (SFSpeechRecognizer on iOS via
 * @capacitor-community/speech-recognition). Mirrors the pathScout.ts
 * safe-availability pattern: on web or unsupported platforms every probe
 * resolves false and the UI simply hides the mic button — the keyboard's
 * dictation key remains the universal fallback.
 */

import { SpeechRecognition } from "@capacitor-community/speech-recognition";

import { announce, cancelSpeech, isSpeechActiveNow } from "./a11y";
import { restoreAudioSessionAfterMic } from "./audio";

/**
 * Wait for a cancelled/finishing utterance to fully settle before the
 * recognizer takes the mic. The native TTS releases the shared
 * AVAudioSession asynchronously after its didCancel/didFinish delegate
 * fires; starting the recognizer while that release is still in flight
 * loses a race where setActive(false) lands on the live mic session and
 * kills capture after a brief window. The native side also guards
 * against this (NavAudioSession.release skips foreign sessions), but
 * ordering here means the race is never even run. Bounded so a stuck
 * "speaking" flag can't wedge the mic button.
 */
async function waitForSpeechToSettle(maxMs = 1500): Promise<void> {
  const t0 = Date.now();
  while (isSpeechActiveNow() && Date.now() - t0 < maxMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
  // Grace for the trailing native session release, which runs on a
  // serial queue after the delegate reports "not speaking".
  await new Promise((r) => setTimeout(r, 150));
}

export async function safeSpeechAvailable(): Promise<boolean> {
  try {
    const r = await SpeechRecognition.available();
    return !!r.available;
  } catch {
    return false;
  }
}

export interface ListenHandle {
  stop: () => Promise<void>;
}

/**
 * Start listening. Partial transcripts stream into `onPartial` (shown live
 * in the input, which doubles as visual feedback); the recognizer's end —
 * via stop(), silence, or error — resolves the final transcript through
 * `onDone` (null when nothing usable was heard).
 */
export async function startListening(
  onPartial: (text: string) => void,
  onDone: (finalText: string | null) => void,
): Promise<ListenHandle | null> {
  try {
    const perm = await SpeechRecognition.requestPermissions();
    if (perm.speechRecognition !== "granted") {
      announce("Microphone permission is needed to speak your route.", {
        interrupt: true,
      });
      return null;
    }
  } catch {
    return null;
  }

  // The mic must not transcribe the app's own voice (whichever TTS
  // engine — native AVSpeechSynthesizer or WebKit — owns it), and the
  // cancelled utterance must be fully torn down before the recognizer
  // touches the audio session (see waitForSpeechToSettle).
  cancelSpeech();
  await waitForSpeechToSettle();

  let last = "";
  let done = false;
  const finish = (text: string | null) => {
    if (done) return;
    done = true;
    void SpeechRecognition.removeAllListeners();
    // The recognizer never restores the audio session it re-categorized
    // (.playAndRecord routes everything to the phone speaker, killing
    // glasses audio for the rest of the session). Hand it back on every
    // exit path: tap-stop, silence/final result, error, failed start.
    void restoreAudioSessionAfterMic();
    onDone(text);
  };

  await SpeechRecognition.addListener("partialResults", (data) => {
    const t = (data.matches?.[0] ?? "").trim();
    if (t) {
      last = t;
      onPartial(t);
    }
  });
  await SpeechRecognition.addListener("listeningState", (data) => {
    if (data.status === "stopped") finish(last || null);
  });

  try {
    await SpeechRecognition.start({
      language: "en-US",
      partialResults: true,
      popup: false,
    });
  } catch {
    finish(null);
    return null;
  }

  return {
    stop: async () => {
      try {
        await SpeechRecognition.stop();
      } catch {
        // recognizer already stopped
      }
      finish(last || null);
    },
  };
}
