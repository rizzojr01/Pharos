/**
 * Push-to-talk speech recognition (SFSpeechRecognizer on iOS via
 * @capacitor-community/speech-recognition). Mirrors the pathScout.ts
 * safe-availability pattern: on web or unsupported platforms every probe
 * resolves false and the UI simply hides the mic button — the keyboard's
 * dictation key remains the universal fallback.
 */

import { SpeechRecognition } from "@capacitor-community/speech-recognition";

import { announce, cancelSpeech } from "./a11y";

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
  // engine — native AVSpeechSynthesizer or WebKit — owns it).
  cancelSpeech();

  let last = "";
  let done = false;
  const finish = (text: string | null) => {
    if (done) return;
    done = true;
    void SpeechRecognition.removeAllListeners();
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
