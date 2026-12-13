import { describe, it, expect, afterEach } from "vitest";
import {
  announce,
  isSpeechEnabled,
  liveAnnouncement,
  setAnnounceTap,
  setSpeechEnabled,
  waitForSpeechEnd,
} from "../src/lib/a11y";

afterEach(() => {
  setSpeechEnabled(true); // restore default for other tests
});

describe("read-aloud toggle", () => {
  it("defaults to enabled", () => {
    expect(isSpeechEnabled()).toBe(true);
  });

  it("toggles off and back on", () => {
    setSpeechEnabled(false);
    expect(isSpeechEnabled()).toBe(false);
    setSpeechEnabled(true);
    expect(isSpeechEnabled()).toBe(true);
  });

  it("still updates the aria-live region when read-aloud is disabled", async () => {
    setSpeechEnabled(false);
    let latest = "";
    const unsub = liveAnnouncement.subscribe((v) => {
      latest = v;
    });
    announce("off route", { dedupeMs: 0 });
    await Promise.resolve(); // flush the queueMicrotask that sets the message
    expect(latest).toBe("off route");
    unsub();
  });
});

describe("waitForSpeechEnd", () => {
  it("resolves immediately when speechSynthesis is unavailable (node/tests)", async () => {
    const t0 = Date.now();
    await waitForSpeechEnd(5_000);
    expect(Date.now() - t0).toBeLessThan(100);
  });
});

describe("haptics", () => {
  // Chrome's navigator.vibrate throws "Illegal invocation" unless called on
  // navigator itself; the stub below does the same. Each haptic must buzz
  // exactly once per Capacitor impact (no second, pattern-replacing call).
  it("calls navigator.vibrate bound, once per impact, and never throws", async () => {
    const { vi } = await import("vitest");
    const calls: unknown[] = [];
    const nav = {
      vibrate(this: unknown, p: unknown) {
        if (this !== nav) throw new TypeError("Illegal invocation");
        calls.push(p);
        return true;
      },
    };
    vi.stubGlobal("navigator", nav);
    try {
      const a = await import("../src/lib/a11y");
      await a.tickHaptic();
      await a.alignedHaptic();
      await a.obstacleHaptic(0);
      await a.arrivalHaptic();
      await a.crossingHaptic();
      await a.finalHaptic();
      // tick, aligned, obstacle, arrival = 1 each; crossing = 2; final = 1
      expect(calls).toHaveLength(7);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves quietly where vibrate is absent (iOS WebKit)", async () => {
    const { vi } = await import("vitest");
    vi.stubGlobal("navigator", {});
    try {
      const a = await import("../src/lib/a11y");
      await expect(a.arrivalHaptic()).resolves.toBeUndefined();
      await expect(a.crossingHaptic()).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("announce tap (test-mode speech log)", () => {
  afterEach(() => setAnnounceTap(null));

  it("sees each message that passes dedupe, once", () => {
    const seen: string[] = [];
    setAnnounceTap((m) => seen.push(m));
    announce("Tap one.", { dedupeMs: 5000 });
    announce("Tap one.", { dedupeMs: 5000 }); // deduped: not spoken, not logged
    announce("Tap two.", { interrupt: true });
    expect(seen).toEqual(["Tap one.", "Tap two."]);
  });

  it("reports spoken=false when read-aloud is off or the call is silent", () => {
    const infos: { spoken: boolean; interrupt: boolean }[] = [];
    setAnnounceTap((_, i) => infos.push(i));
    announce("Silent one.", { silent: true });
    setSpeechEnabled(false);
    announce("Muted one.", { interrupt: true });
    expect(infos).toEqual([
      { spoken: false, interrupt: false },
      { spoken: false, interrupt: true },
    ]);
  });

  it("a throwing tap never blocks the announcement; null stops it", async () => {
    let latest = "";
    const unsub = liveAnnouncement.subscribe((v) => (latest = v));
    setAnnounceTap(() => { throw new Error("disk full"); });
    expect(() => announce("Still announced.", { silent: true })).not.toThrow();
    await Promise.resolve();
    expect(latest).toBe("Still announced.");
    const seen: string[] = [];
    setAnnounceTap((m) => seen.push(m));
    setAnnounceTap(null);
    announce("Untapped.", { silent: true });
    expect(seen).toEqual([]);
    unsub();
  });
});
