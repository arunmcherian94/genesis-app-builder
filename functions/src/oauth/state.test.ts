import { describe, expect, it } from "vitest";

import { cookieMatchesState, hashState, newState } from "./state.js";

describe("OAuth state", () => {
  it("is 32 random bytes, base64url, fresh each time", () => {
    const a = newState();
    expect(a).toMatch(/^[\w-]+$/);
    expect(Buffer.from(a, "base64url")).toHaveLength(32);
    expect(newState()).not.toBe(a);
  });

  it("hashes to a stable SHA-256 hex document ID that differs from the state", () => {
    const s = newState();
    expect(hashState(s)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashState(s)).toBe(hashState(s));
    expect(hashState(s)).not.toBe(hashState(newState()));
  });

  it("cookie must exactly match the state", () => {
    const s = newState();
    expect(cookieMatchesState(s, s)).toBe(true);
    expect(cookieMatchesState(undefined, s)).toBe(false);
    expect(cookieMatchesState("", s)).toBe(false);
    expect(cookieMatchesState(newState(), s)).toBe(false);
    expect(cookieMatchesState(s.slice(0, -1), s)).toBe(false); // shorter
    expect(cookieMatchesState(`${s}x`, s)).toBe(false); // longer
  });
});
