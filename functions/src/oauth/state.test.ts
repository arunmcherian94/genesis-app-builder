import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  bindingMatches,
  hashBinding,
  newBrowserBinding,
  newNonce,
  signState,
  verifyState,
  type StatePayload,
} from "./state.js";

const SECRET = "test-state-secret";
const NOW = 1_800_000_000_000;
const payload: StatePayload = { uid: "user-1", nonce: newNonce(), exp: NOW / 1000 + 600, bh: hashBinding("b") };

/** Signs an arbitrary body the same way signState does. */
function signRaw(body: string): string {
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

describe("state", () => {
  it("round trips", () => {
    expect(verifyState(signState(payload, SECRET), SECRET, NOW)).toEqual({ ok: true, payload });
  });

  it("nonce is 32 random bytes, base64url", () => {
    const n = newNonce();
    expect(Buffer.from(n, "base64url")).toHaveLength(32);
    expect(n).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(newNonce()).not.toBe(n);
  });

  it("rejects a tampered payload", () => {
    const [, sig] = signState(payload, SECRET).split(".");
    const forged = Buffer.from(JSON.stringify({ ...payload, uid: "attacker" })).toString("base64url");
    expect(verifyState(`${forged}.${sig}`, SECRET, NOW)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a tampered or truncated signature", () => {
    const token = signState(payload, SECRET);
    const flipped = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
    expect(verifyState(flipped, SECRET, NOW)).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyState(token.slice(0, -5), SECRET, NOW)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects the wrong secret", () => {
    expect(verifyState(signState(payload, SECRET), "other", NOW)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects an expired state, including exactly at expiry", () => {
    const token = signState(payload, SECRET);
    expect(verifyState(token, SECRET, payload.exp * 1000 - 1).ok).toBe(true);
    expect(verifyState(token, SECRET, payload.exp * 1000)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects garbage", () => {
    for (const bad of ["", ".", "abc", "a.b.c", ".sig", "body."]) {
      expect(verifyState(bad, SECRET, NOW).ok, bad).toBe(false);
    }
    expect(verifyState("abc", SECRET, NOW)).toEqual({ ok: false, reason: "bad_format" });
  });

  it("rejects a correctly signed but malformed payload", () => {
    const bodies = [
      Buffer.from("not json").toString("base64url"),
      ...[
        { uid: "u" },
        { uid: "", nonce: "n", exp: 1, bh: "h" },
        { uid: "u", nonce: "n", exp: 9e9 },
        { uid: "u", nonce: "n", exp: 9e9, bh: "" },
        "str",
        null,
      ].map((v) =>
        Buffer.from(JSON.stringify(v)).toString("base64url"),
      ),
    ];
    for (const body of bodies) {
      expect(verifyState(signRaw(body), SECRET, NOW)).toEqual({ ok: false, reason: "bad_format" });
    }
  });
});

describe("browser binding", () => {
  it("is 32 random bytes, base64url", () => {
    const b = newBrowserBinding();
    expect(Buffer.from(b, "base64url")).toHaveLength(32);
    expect(newBrowserBinding()).not.toBe(b);
  });

  it("matches only the value it was hashed from", () => {
    const b = newBrowserBinding();
    const h = hashBinding(b);
    expect(h).not.toContain(b);
    expect(bindingMatches(b, h)).toBe(true);
    expect(bindingMatches(newBrowserBinding(), h)).toBe(false);
    expect(bindingMatches(undefined, h)).toBe(false);
    expect(bindingMatches("", h)).toBe(false);
    expect(bindingMatches(b, "short")).toBe(false);
  });
});
