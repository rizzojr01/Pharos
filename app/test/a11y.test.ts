import { describe, it, expect, afterEach } from "vitest";
import {
  announce,
  isSpeechEnabled,
  liveAnnouncement,
  setSpeechEnabled,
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
