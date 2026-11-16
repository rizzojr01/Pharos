import { expect, test, type Page } from "@playwright/test";

/**
 * N3 (field-test regression): VoiceOver lost its place in the spoken-walk
 * flow. The button the user activated is disabled ("Understanding...") or
 * removed (an option, Confirm, Cancel) by the very state change it causes,
 * WebKit drops focus to <body>, and VoiceOver restarts from the top of the
 * screen -- the user has to swipe through everything to find what just
 * appeared. Each step must move focus to the new content instead.
 *
 * Buttons are activated with Enter on a focused button, the keyboard
 * equivalent of a VoiceOver double-tap, so focus starts where a VoiceOver
 * user's would. Focus checks are soft so one run reports every step that
 * loses focus (and a recording run always completes the flow). Network traffic is replayed from e2e/fixtures/*.har
 * (re-record with `npm run test:e2e:record`).
 */

const RECORD = !!process.env.PHAROS_E2E_RECORD;

async function setUp(page: Page, har: string): Promise<void> {
  await page.routeFromHAR(`e2e/fixtures/${har}`, {
    url: /^https:\/\//,
    update: RECORD,
    updateContent: "embed",
    notFound: "abort",
  });
  await page.addInitScript(() => {
    // GPS with speed + course and a compass, so navigation can start
    // headless; speech is stubbed (WebKit headless has no voices).
    const fix = () => ({
      coords: {
        latitude: 40.7812, longitude: -73.9665, accuracy: 5,
        altitude: null, altitudeAccuracy: null, heading: 0, speed: 0,
      },
      timestamp: Date.now(),
    });
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: (ok: PositionCallback) => setTimeout(() => ok(fix() as GeolocationPosition), 10),
        watchPosition: (ok: PositionCallback) => {
          setTimeout(() => ok(fix() as GeolocationPosition), 10);
          return 1;
        },
        clearWatch: () => {},
      },
    });
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: (u: SpeechSynthesisUtterance) => setTimeout(() => u.onend?.(new Event("end") as SpeechSynthesisEvent), 5),
        cancel() {}, pause() {}, resume() {},
        getVoices: () => [], speaking: false, pending: false,
        addEventListener() {}, removeEventListener() {},
      },
    });
  });
  await page.goto("/");
}

/** Activate a button the way VoiceOver does: focus it, then press. */
async function activate(page: Page, name: RegExp): Promise<void> {
  const button = page.getByRole("button", { name });
  await button.focus();
  await page.keyboard.press("Enter");
}

/** The "Describe your walk" fieldset (the same text is also mirrored in the
 *  app-wide live region, which must not match). */
function nlSection(page: Page) {
  return page.locator("fieldset").filter({ has: page.locator("#nl-q") });
}

async function understand(page: Page, utterance: string): Promise<void> {
  await page.locator("#nl-q").fill(utterance);
  await activate(page, /^Understand$/);
}

test("focus follows the open-ended walk flow into navigation", async ({ page }) => {
  await setUp(page, "walk-20-min.har");
  await understand(page, "I want to go on a 20 minute walk");

  // 1. Loop options appear: focus on the prompt, options next in order.
  const prompt = nlSection(page).getByText("Choose a walk:");
  await expect(prompt).toBeVisible({ timeout: 45_000 });
  await expect.soft(prompt).toBeFocused();

  // 2. An option is chosen: focus on the read-back, Confirm next.
  await activate(page, /^Option 3/);
  // The read-back of the chosen loop ("..., about 0.9 miles, 18 minutes").
  const summary = nlSection(page).getByText(/about [\d.]+ miles?, \d+ minutes$/);
  await expect(summary).toBeVisible();
  await expect.soft(summary).toBeFocused();

  // 3. Confirm: the Navigate screen takes focus at its heading.
  await activate(page, /^Confirm/);
  const heading = page.getByRole("heading", { name: "Navigate", level: 1 });
  await expect(heading).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("group", { name: "Navigation status" })).toBeVisible({ timeout: 45_000 });
  await expect.soft(heading).toBeFocused();
});

test("focus moves to a clarifying question and back to the text box on Cancel", async ({ page }) => {
  await setUp(page, "clarify.har");
  await understand(page, "take me to central park center");

  const question = nlSection(page).getByText(/^Did you mean/);
  await expect(question).toBeVisible({ timeout: 45_000 });
  await expect.soft(question).toBeFocused();

  await activate(page, /^Cancel$/);
  await expect.soft(page.locator("#nl-q")).toBeFocused();
});

test("focus returns to the text box when understanding fails", async ({ page }) => {
  await setUp(page, "walk-20-min.har");
  // Take the network away: the proxy call fails and an error is shown.
  await page.route(/^https:\/\//, (route) => route.abort());
  await understand(page, "I want to go on a 20 minute walk");
  await expect(nlSection(page).getByRole("alert")).toBeVisible({ timeout: 45_000 });
  await expect.soft(page.locator("#nl-q")).toBeFocused();
});
