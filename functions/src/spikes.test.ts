import { describe, expect, it } from "vitest";

import { loadSpikeConfig, SPIKE_DEFAULTS } from "./config.js";
import { sseEvent } from "./spikes.js";

describe("sseEvent", () => {
  it("formats an event name and JSON data as one SSE frame", () => {
    expect(sseEvent("token", { i: 1, t: 200 })).toBe('event: token\ndata: {"i":1,"t":200}\n\n');
  });
});

describe("loadSpikeConfig", () => {
  it("uses defaults and honours overrides", () => {
    expect(loadSpikeConfig({})).toEqual(SPIKE_DEFAULTS);
    expect(loadSpikeConfig({ SPIKE_DURATION_MS: "5000" }).durationMs).toBe(5000);
    expect(() => loadSpikeConfig({ SPIKE_DURATION_MS: "0" })).toThrow();
  });
});
