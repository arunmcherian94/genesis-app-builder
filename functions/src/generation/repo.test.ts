// The pure day helpers of the generation repo. The Firestore parts run
// against the emulator (lock.emulator.test.ts, save.emulator.test.ts).
import { describe, expect, it } from "vitest";

import { quotaDocId, secondsToNextUtcMidnight, utcDayKey } from "./repo.js";

describe("UTC day helpers", () => {
  it("day key is the UTC date, not the local one", () => {
    // 23:30 UTC on 7 Dec is already 8 Dec in India (UTC+5:30).
    const ms = Date.UTC(2026, 11, 7, 23, 30);
    expect(utcDayKey(ms)).toBe("2026-12-07");
    expect(quotaDocId("u1", ms)).toBe("gen_u1_2026-12-07");
  });

  it("seconds to midnight UTC: rounded up, at least 1, a full day at midnight", () => {
    expect(secondsToNextUtcMidnight(Date.UTC(2026, 11, 7, 22, 0, 0))).toBe(7200);
    expect(secondsToNextUtcMidnight(Date.UTC(2026, 11, 7, 23, 59, 59, 500))).toBe(1);
    expect(secondsToNextUtcMidnight(Date.UTC(2026, 11, 8))).toBe(86_400);
  });
});
