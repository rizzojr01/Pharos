import { describe, expect, it } from "vitest";

import { beaconTurns, roundFt, sentence, turnAtAlongFt, turnPhrase } from "../src/lib/turns";
import { cumulativePolylineLengthsFt } from "../src/lib/crossings";
import type { LonLat } from "../src/lib/beacon";

const FT_PER_DEG_LAT = 364_000;
const FT_PER_DEG_LON = 364_000 * Math.cos((40.78 * Math.PI) / 180);
const pt = (xFt: number, yFt: number): LonLat => [
  -73.96 + xFt / FT_PER_DEG_LON,
  40.78 + yFt / FT_PER_DEG_LAT,
];

describe("turnPhrase", () => {
  it("classifies by angle and side", () => {
    expect(turnPhrase(5).phrase).toBe("continue straight");
    expect(turnPhrase(40).phrase).toBe("bear right");
    expect(turnPhrase(-40).phrase).toBe("bear left");
    expect(turnPhrase(90).phrase).toBe("turn right");
    expect(turnPhrase(-95).phrase).toBe("turn left");
    expect(turnPhrase(140).phrase).toBe("turn sharply right");
    expect(turnPhrase(-175).phrase).toBe("make a U-turn");
    expect(turnPhrase(90).side).toBe("right");
    expect(turnPhrase(0).side).toBeNull();
  });
});

describe("turnAtAlongFt / beaconTurns", () => {
  // North 200 ft, then east 200 ft: a right-angle right turn at 200 ft.
  const route = [pt(0, 0), pt(0, 200), pt(200, 200)];
  const cum = cumulativePolylineLengthsFt(route);

  it("sees a right turn at the corner and straight elsewhere", () => {
    const corner = turnAtAlongFt(route, cum, 200);
    expect(corner.kind).toBe("turn");
    expect(corner.side).toBe("right");
    expect(Math.abs(corner.signedDeg - 90)).toBeLessThan(3);
    expect(turnAtAlongFt(route, cum, 100).kind).toBe("straight");
  });

  it("treats route ends as straight", () => {
    expect(turnAtAlongFt(route, cum, 0).kind).toBe("straight");
    expect(turnAtAlongFt(route, cum, 400).kind).toBe("straight");
  });

  it("maps every beacon", () => {
    const turns = beaconTurns(route, cum, [0, 200, 400]);
    expect(turns.map((t) => t.kind)).toEqual(["straight", "turn", "straight"]);
  });

  it("left turn when the route bends west", () => {
    const left = [pt(0, 0), pt(0, 200), pt(-200, 200)];
    const t = turnAtAlongFt(left, cumulativePolylineLengthsFt(left), 200);
    expect(t.phrase).toBe("turn left");
  });
});

describe("speech helpers", () => {
  it("capitalises and rounds", () => {
    expect(sentence("turn left")).toBe("Turn left");
    expect(roundFt(63)).toBe(60);
    expect(roundFt(3)).toBe(10);
  });
});
