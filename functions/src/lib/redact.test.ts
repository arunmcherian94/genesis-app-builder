import { describe, expect, it } from "vitest";

import { redact, redactString } from "./redact.js";

describe("redactString", () => {
  it("masks emails keeping first char and domain", () => {
    expect(redactString("mail john@example.com now")).toBe("mail j***@example.com now");
    expect(redactString("a.b+c@sub.example.co.uk")).toBe("a***@sub.example.co.uk");
  });

  it("masks phone numbers keeping the last 4 digits", () => {
    expect(redactString("+91 98765 41234")).toBe("********1234");
    expect(redactString("call (415) 555-2671 today")).toBe("call ******2671 today");
    expect(redactString("415.555.2671")).toBe("******2671");
    expect(redactString("+44 20 7946 0958")).toBe("********0958");
  });

  it("masks card numbers keeping the last 4 digits", () => {
    expect(redactString("4111 1111 1111 4821")).toBe("**** **** **** 4821");
    expect(redactString("4111-1111-1111-4821")).toBe("**** **** **** 4821");
    expect(redactString("4111111111114821")).toBe("**** **** **** 4821");
  });

  it("treats a card as a card, not a phone", () => {
    expect(redactString("card 4111 1111 1111 1111")).toBe("card **** **** **** 1111");
  });

  it("does not touch IDs, timestamps or small numbers", () => {
    const samples = [
      "uid Zx8Qm2LkP0aBcD3eFgHiJkLmNoPq", // 28 alphanumeric
      "doc 5kQ2mXp9LzR7tYvB3nWc", // 20 chars
      "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "2026-12-06T10:20:30.123Z",
      "2026-12-06 10:20:30",
      "port 5001 status 404 took 1234ms",
      "requestId 9f1c2a7e4b6d4e0f8a3b5c7d9e1f2a4b",
    ];
    for (const s of samples) expect(redactString(s)).toBe(s);
  });
});

describe("redact", () => {
  it("redacts nested objects and arrays without mutating", () => {
    const input = { a: { email: "john@example.com" }, list: ["+91 98765 41234", { x: "ok" }] };
    const out = redact(input);
    expect(out).toEqual({ a: { email: "j***@example.com" }, list: ["********1234", { x: "ok" }] });
    expect(input.a.email).toBe("john@example.com");
  });

  it("leaves numbers, booleans and null alone", () => {
    expect(redact({ n: 9876543210, b: true, z: null })).toEqual({
      n: 9876543210,
      b: true,
      z: null,
    });
  });

  it("masks values of secret-looking keys, case-insensitively", () => {
    const out = redact({
      Authorization: "Bearer abc",
      accessToken: "t",
      PASSWORD: "p",
      clientSecret: "s",
      apiKey: "k",
      api_key: "k",
      Cookie: "c",
      tokens: 120,
      safe: "fine",
    });
    expect(out).toEqual({
      Authorization: "[REDACTED]",
      accessToken: "[REDACTED]",
      PASSWORD: "[REDACTED]",
      clientSecret: "[REDACTED]",
      apiKey: "[REDACTED]",
      api_key: "[REDACTED]",
      Cookie: "[REDACTED]",
      tokens: 120,
      safe: "fine",
    });
  });

  it("survives cycles", () => {
    const a: Record<string, unknown> = { name: "x@y.com" };
    a.self = a;
    expect(redact(a)).toEqual({ name: "x***@y.com", self: "[Circular]" });
  });

  it("does not flag shared (non-circular) references", () => {
    const shared = { e: "john@example.com" };
    expect(redact({ a: shared, b: shared })).toEqual({
      a: { e: "j***@example.com" },
      b: { e: "j***@example.com" },
    });
  });

  it("converts errors to redacted name/message/stack", () => {
    const err = new Error("bad user john@example.com");
    const out = redact({ err }) as unknown as { err: { name: string; message: string; stack: string } };
    expect(out.err.name).toBe("Error");
    expect(out.err.message).toBe("bad user j***@example.com");
    expect(out.err.stack).not.toContain("john@example.com");
  });
});
