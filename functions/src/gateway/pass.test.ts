// Preview pass signing and verification (S5 AC3). Pure: no Firestore, no network.
import { SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";

import { issuePass, PASS_AUDIENCE, PASS_ISSUER, PassSecretError, verifyPass, type PassInput } from "./pass.js";

const SECRET = "s".repeat(32);
const OTHER_SECRET = "o".repeat(32);
const NOW = 1_800_000_000_000;
const TTL = 3600;
const INPUT: PassInput = {
  uid: "user-1",
  projectId: "p1",
  locationId: "loc1",
  functions: ["contacts.search", "calendars.list"],
  passVersion: 2,
};

/** A token signed like a pass, with chosen claims and algorithm. */
function sign(claims: Record<string, unknown>, opts: { alg?: string; secret?: string } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? "HS256" })
    .sign(new TextEncoder().encode(opts.secret ?? SECRET));
}

const iat = Math.floor(NOW / 1000);
const validClaims = {
  sub: "user-1",
  pid: "p1",
  loc: "loc1",
  fns: ["contacts.search"],
  pv: 1,
  jti: "pass-1",
  iat,
  exp: iat + TTL,
  iss: PASS_ISSUER,
  aud: PASS_AUDIENCE,
};

describe("preview pass", () => {
  it("round-trips", async () => {
    const { token, claims } = await issuePass(SECRET, INPUT, NOW, TTL);
    expect(claims).toMatchObject({
      sub: "user-1",
      pid: "p1",
      loc: "loc1",
      fns: ["contacts.search", "calendars.list"],
      pv: 2,
      iat,
      exp: iat + TTL,
    });
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    await expect(verifyPass(SECRET, token, NOW + 1000)).resolves.toEqual(claims);
  });

  it("gives every pass its own ID", async () => {
    const a = await issuePass(SECRET, INPUT, NOW, TTL);
    const b = await issuePass(SECRET, INPUT, NOW, TTL);
    expect(a.claims.jti).not.toBe(b.claims.jti);
  });

  it("rejects a tampered signature", async () => {
    const { token } = await issuePass(SECRET, INPUT, NOW, TTL);
    const last = token.at(-2) === "A" ? "B" : "A";
    const tampered = `${token.slice(0, -2)}${last}${token.slice(-1)}`;
    await expect(verifyPass(SECRET, tampered, NOW)).resolves.toBeNull();
  });

  it("rejects a tampered payload", async () => {
    const { token } = await issuePass(SECRET, INPUT, NOW, TTL);
    const [header, , signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...validClaims, pid: "someone-elses" })).toString("base64url");
    await expect(verifyPass(SECRET, `${header}.${forged}.${signature}`, NOW)).resolves.toBeNull();
  });

  it("rejects an expired pass", async () => {
    const { token } = await issuePass(SECRET, INPUT, NOW, TTL);
    await expect(verifyPass(SECRET, token, NOW + (TTL - 1) * 1000)).resolves.not.toBeNull();
    await expect(verifyPass(SECRET, token, NOW + TTL * 1000)).resolves.toBeNull();
  });

  it("rejects a pass signed with another secret", async () => {
    const { token } = await issuePass(OTHER_SECRET, INPUT, NOW, TTL);
    await expect(verifyPass(SECRET, token, NOW)).resolves.toBeNull();
  });

  it("rejects alg none and any algorithm other than HS256", async () => {
    const unsigned = new UnsecuredJWT(validClaims).encode();
    await expect(verifyPass(SECRET, unsigned, NOW)).resolves.toBeNull();
    await expect(verifyPass(SECRET, await sign(validClaims, { alg: "HS512" }), NOW)).resolves.toBeNull();
    // Same claims, HS256: accepted, so the two rejections above are about the algorithm.
    await expect(verifyPass(SECRET, await sign(validClaims), NOW)).resolves.not.toBeNull();
  });

  it("rejects a wrong issuer or audience", async () => {
    await expect(verifyPass(SECRET, await sign({ ...validClaims, iss: "other" }), NOW)).resolves.toBeNull();
    await expect(verifyPass(SECRET, await sign({ ...validClaims, aud: "other" }), NOW)).resolves.toBeNull();
  });

  it("rejects a missing or ill-typed claim", async () => {
    for (const name of ["sub", "pid", "loc", "fns", "pv", "jti", "iat", "exp"] as const) {
      const claims: Record<string, unknown> = { ...validClaims };
      delete claims[name];
      await expect(verifyPass(SECRET, await sign(claims), NOW), `without ${name}`).resolves.toBeNull();
    }
    await expect(verifyPass(SECRET, await sign({ ...validClaims, pv: "1" }), NOW)).resolves.toBeNull();
    await expect(verifyPass(SECRET, await sign({ ...validClaims, fns: "contacts.search" }), NOW)).resolves.toBeNull();
    await expect(verifyPass(SECRET, await sign({ ...validClaims, fns: [1] }), NOW)).resolves.toBeNull();
  });

  it("rejects garbage", async () => {
    await expect(verifyPass(SECRET, "not-a-jwt", NOW)).resolves.toBeNull();
    await expect(verifyPass(SECRET, "", NOW)).resolves.toBeNull();
  });

  it("refuses a signing secret shorter than 32 bytes, without its value in the error", async () => {
    const short = "short-secret-value";
    const issued = issuePass(short, INPUT, NOW, TTL);
    await expect(issued).rejects.toBeInstanceOf(PassSecretError);
    await expect(issued).rejects.not.toThrow(short);
    await expect(verifyPass("", "x.y.z", NOW)).rejects.toMatchObject({ status: 500 });
  });
});
