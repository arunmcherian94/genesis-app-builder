// Single-flight token refresh (S3 AC4, AC7) against the Firestore emulator
// (P8: the transaction is the thing under test). Run: `npm run test:rules`.
import { randomUUID } from "node:crypto";

import { deleteApp, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Logger } from "../lib/logger.js";
import { createTokenProvider, TokenError, type RefreshFn, type TokenSet } from "./refresh.js";

const SKEW = 300;
const LOCK = 30;
const HOUR = 3600 * 1000;

let app: App;
let db: Firestore;

beforeAll(() => {
  // FIRESTORE_EMULATOR_HOST is set by `firebase emulators:exec`.
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run with `npm run test:rules` (needs the emulator)");
  // Stops google-auth-library probing the GCP metadata server (a multi-second
  // timeout off Google Cloud); the emulator ignores auth.
  process.env.METADATA_SERVER_DETECTION ??= "none";
  app = initializeApp({ projectId: "demo-genesis" }, `refresh-test-${randomUUID()}`);
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

// Each test uses its own uid, so no clearing is needed between tests.
let uid: string;
const LOC = "loc-1";
const REQ = "req-1";
let clock: number;
let logs: { level: string; message: string; fields: unknown }[];

const logger: Logger = {
  info: (message, fields) => logs.push({ level: "info", message, fields }),
  warn: (message, fields) => logs.push({ level: "warn", message, fields }),
  error: (message, fields) => logs.push({ level: "error", message, fields }),
};

beforeEach(() => {
  uid = `u-${randomUUID()}`;
  clock = Date.now();
  logs = [];
});

const connRef = () => db.doc(`hlConnections/${uid}_${LOC}`);
const locRef = () => db.doc(`users/${uid}/locations/${LOC}`);

async function seed(overrides: Record<string, unknown> = {}): Promise<void> {
  await connRef().set({
    uid,
    locationId: LOC,
    companyId: "co-1",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    expiresAt: Timestamp.fromMillis(clock - 1000), // expired by default
    scopes: ["contacts.readonly"],
    status: "connected",
    refreshLockUntil: null,
    refreshLockId: null,
    ...overrides,
  });
  await locRef().set({ locationName: "Test", status: "connected", schemaVersion: 1 });
}

const freshTokens = (n = 1): TokenSet => ({
  accessToken: `access-new-${n}`,
  refreshToken: `refresh-new-${n}`,
  expiresIn: 86399,
  scopes: ["contacts.readonly", "calendars.readonly"],
  userType: "Location",
  locationId: LOC,
  companyId: "co-1",
});

function provider(refresh: RefreshFn, extra: Partial<Parameters<typeof createTokenProvider>[0]> = {}) {
  return createTokenProvider({
    db,
    refresh,
    skewSeconds: SKEW,
    lockSeconds: LOCK,
    now: () => clock,
    logger,
    waitInitialMs: 20,
    waitMaxMs: 100,
    ...extra,
  });
}

const kindOf = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TokenError);
  return (err as TokenError).kind;
};

describe("getAccessToken", () => {
  it("returns the stored token while it is valid, without refreshing or writing", async () => {
    await seed({ expiresAt: Timestamp.fromMillis(clock + HOUR) });
    const before = (await connRef().get()).updateTime;
    const refresh = vi.fn<RefreshFn>();
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-old");
    expect(refresh).not.toHaveBeenCalled();
    expect((await connRef().get()).updateTime?.isEqual(before!)).toBe(true);
  });

  it("refreshes a token inside the skew window", async () => {
    await seed({ expiresAt: Timestamp.fromMillis(clock + (SKEW - 10) * 1000) });
    const refresh = vi.fn<RefreshFn>().mockResolvedValue(freshTokens());
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-new-1");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("expired → one refresh with the stored refresh token; new tokens persisted, lock cleared", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockResolvedValue(freshTokens());
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-new-1");
    expect(refresh).toHaveBeenCalledExactlyOnceWith("refresh-old");
    const c = (await connRef().get()).data()!;
    expect(c).toMatchObject({
      accessToken: "access-new-1",
      refreshToken: "refresh-new-1",
      scopes: ["contacts.readonly", "calendars.readonly"],
      status: "connected",
      refreshLockUntil: null,
      refreshLockId: null,
    });
    expect((c.expiresAt as Timestamp).toMillis()).toBe(clock + 86399 * 1000);
    expect(c.updatedAt).toBeInstanceOf(Timestamp);
  });

  it("two concurrent calls → exactly one refresh, both get the new token", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return freshTokens();
    });
    const p = provider(refresh);
    const results = await Promise.all([p.getAccessToken(uid, LOC, REQ), p.getAccessToken(uid, LOC, REQ)]);
    expect(results).toEqual(["access-new-1", "access-new-1"]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("two concurrent calls from separate providers (instances) → exactly one refresh", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return freshTokens();
    });
    const results = await Promise.all([
      provider(refresh).getAccessToken(uid, LOC, REQ),
      provider(refresh).getAccessToken(uid, LOC, REQ),
      provider(refresh).getAccessToken(uid, LOC, REQ),
    ]);
    expect(results).toEqual(["access-new-1", "access-new-1", "access-new-1"]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("invalid_grant → both documents needs_reconnect, lock cleared, reconnect_required", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockRejectedValue(Object.assign(new Error("bad"), { kind: "invalid_grant" }));
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("reconnect_required");
    expect((await connRef().get()).data()).toMatchObject({ status: "needs_reconnect", refreshLockId: null, refreshLockUntil: null });
    expect((await locRef().get()).data()).toMatchObject({ status: "needs_reconnect", schemaVersion: 1 });
    // Later calls fail fast without calling HighLevel.
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("reconnect_required");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("transient error → lock released, still connected, upstream error, no retry", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockRejectedValue(Object.assign(new Error("503"), { kind: "upstream" }));
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("upstream");
    expect(refresh).toHaveBeenCalledOnce();
    expect((await connRef().get()).data()).toMatchObject({
      status: "connected",
      refreshToken: "refresh-old",
      refreshLockId: null,
      refreshLockUntil: null,
    });
    expect((await locRef().get()).data()).toMatchObject({ status: "connected" });
  });

  it("invalid_client → configuration error: still connected, lock released, error logged, misconfigured", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockRejectedValue(Object.assign(new Error("401"), { kind: "invalid_client" }));
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("misconfigured");
    expect(refresh).toHaveBeenCalledOnce();
    expect((await connRef().get()).data()).toMatchObject({
      status: "connected",
      refreshToken: "refresh-old",
      refreshLockId: null,
      refreshLockUntil: null,
    });
    expect((await locRef().get()).data()).toMatchObject({ status: "connected" });
    expect(logs.at(-1)).toMatchObject({ level: "error", fields: { outcome: "client_rejected" } });
  });

  it("an error without a kind counts as transient", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockRejectedValue(new TypeError("fetch failed"));
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("upstream");
    expect((await connRef().get()).data()).toMatchObject({ status: "connected" });
  });

  it("missing connection → not_connected", async () => {
    expect(await kindOf(provider(vi.fn<RefreshFn>()).getAccessToken(uid, LOC, REQ))).toBe("not_connected");
  });

  it("needs_reconnect connection → reconnect_required even if the token looks valid", async () => {
    await seed({ status: "needs_reconnect", expiresAt: Timestamp.fromMillis(clock + HOUR) });
    const refresh = vi.fn<RefreshFn>();
    expect(await kindOf(provider(refresh).getAccessToken(uid, LOC, REQ))).toBe("reconnect_required");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a stale lock from a crashed holder is taken over", async () => {
    await seed({ refreshLockUntil: Timestamp.fromMillis(clock - 1), refreshLockId: "crashed-holder" });
    const refresh = vi.fn<RefreshFn>().mockResolvedValue(freshTokens());
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-new-1");
    expect(refresh).toHaveBeenCalledOnce();
    expect((await connRef().get()).data()).toMatchObject({ refreshLockId: null, refreshLockUntil: null });
  });

  it("a live lock held for the whole wait → busy, no refresh", async () => {
    await seed({ refreshLockUntil: Timestamp.fromMillis(clock + LOCK * 1000 + 5000), refreshLockId: "other" });
    const refresh = vi.fn<RefreshFn>();
    // The fake sleep advances the fake clock, so the wait ends without real time passing.
    const sleep = async (ms: number) => {
      clock += ms;
    };
    expect(await kindOf(provider(refresh, { sleep }).getAccessToken(uid, LOC, REQ))).toBe("busy");
    expect(refresh).not.toHaveBeenCalled();
    expect((await connRef().get()).data()).toMatchObject({ refreshLockId: "other" });
  });

  it("waits are jittered between half and the full backoff step", async () => {
    for (const [r, first] of [
      [0, 10],
      [0.5, 15],
    ] as const) {
      // A lock that outlives the whole wait, so the caller only ever sleeps.
      await seed({ refreshLockUntil: Timestamp.fromMillis(clock + LOCK * 1000 + 5000), refreshLockId: "other" });
      const waits: number[] = [];
      const sleep = async (ms: number) => {
        waits.push(ms);
        clock += 10_000; // end the wait quickly
      };
      await provider(vi.fn<RefreshFn>(), { sleep, random: () => r }).getAccessToken(uid, LOC, REQ).catch(() => undefined);
      // waitInitialMs is 20: the first sleep is 10 + r × 10, then the step doubles.
      expect(waits[0]).toBe(first);
      expect(waits[1]).toBe(first * 2);
    }
  });

  it("lock taken over mid-refresh but token not rotated → still writes ours, leaves the other lock", async () => {
    await seed();
    const refresh: RefreshFn = async () => {
      // Our lock "expired" and another holder claimed it while HighLevel was slow.
      await connRef().update({ refreshLockId: "other", refreshLockUntil: Timestamp.fromMillis(clock + 10_000) });
      return freshTokens();
    };
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-new-1");
    expect((await connRef().get()).data()).toMatchObject({
      accessToken: "access-new-1",
      refreshToken: "refresh-new-1",
      refreshLockId: "other",
    });
    expect(logs.at(-1)?.fields).toMatchObject({ outcome: "refreshed" });
  });

  it("tokens replaced mid-refresh (reconnect) → stored tokens kept, our access token returned", async () => {
    await seed();
    const refresh: RefreshFn = async () => {
      await connRef().update({ accessToken: "access-reconnect", refreshToken: "refresh-reconnect" });
      return freshTokens();
    };
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-new-1");
    expect((await connRef().get()).data()).toMatchObject({ accessToken: "access-reconnect", refreshToken: "refresh-reconnect" });
    expect(logs.at(-1)?.fields).toMatchObject({ outcome: "refreshed_superseded" });
  });

  it("invalid_grant after someone else rotated the token → returns their token, stays connected", async () => {
    await seed();
    const refresh: RefreshFn = async () => {
      await connRef().update({
        accessToken: "access-rotated",
        refreshToken: "refresh-rotated",
        expiresAt: Timestamp.fromMillis(clock + HOUR),
      });
      throw Object.assign(new Error("used"), { kind: "invalid_grant" });
    };
    await expect(provider(refresh).getAccessToken(uid, LOC, REQ)).resolves.toBe("access-rotated");
    expect((await connRef().get()).data()).toMatchObject({ status: "connected", refreshLockId: null });
    expect((await locRef().get()).data()).toMatchObject({ status: "connected" });
  });

  it("logs one line per refresh attempt with uid, locationId, outcome, latency, and no tokens", async () => {
    await seed();
    const ok = provider(vi.fn<RefreshFn>().mockResolvedValue(freshTokens()));
    await ok.getAccessToken(uid, LOC, REQ);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ message: "hl.refresh", fields: { requestId: REQ, uid, locationId: LOC, outcome: "refreshed" } });
    expect(typeof (logs[0]!.fields as { latencyMs: unknown }).latencyMs).toBe("number");

    // Failure paths too; the upstream error message itself carries a token.
    await connRef().update({ expiresAt: Timestamp.fromMillis(clock - 1) });
    const leaky = Object.assign(new Error("refresh-new-1 rejected"), { kind: "upstream" });
    await provider(vi.fn<RefreshFn>().mockRejectedValue(leaky)).getAccessToken(uid, LOC, REQ).catch(() => undefined);
    await provider(vi.fn<RefreshFn>().mockRejectedValue(Object.assign(leaky, { kind: "invalid_grant" })))
      .getAccessToken(uid, LOC, REQ)
      .catch(() => undefined);

    expect(logs.map((l) => (l.fields as { outcome: string }).outcome)).toEqual(["refreshed", "upstream_error", "invalid_grant"]);
    expect(logs.every((l) => (l.fields as { requestId?: string }).requestId === REQ)).toBe(true);
    const text = JSON.stringify(logs);
    for (const secret of ["access-old", "refresh-old", "access-new-1", "refresh-new-1"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("getAccess", () => {
  it("returns the stored scopes with a valid token, without refreshing", async () => {
    await seed({ expiresAt: Timestamp.fromMillis(clock + HOUR), scopes: ["contacts.readonly", "calendars.readonly"] });
    const refresh = vi.fn<RefreshFn>();
    await expect(provider(refresh).getAccess(uid, LOC, REQ)).resolves.toEqual({
      accessToken: "access-old",
      scopes: ["contacts.readonly", "calendars.readonly"],
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("returns HighLevel's scopes after a refresh", async () => {
    await seed();
    const refresh = vi.fn<RefreshFn>().mockResolvedValue(freshTokens());
    await expect(provider(refresh).getAccess(uid, LOC, REQ)).resolves.toEqual({
      accessToken: "access-new-1",
      scopes: ["contacts.readonly", "calendars.readonly"],
    });
  });

  it("refresh without scope keeps the stored scopes", async () => {
    await seed({ scopes: ["contacts.readonly", "calendars.readonly"] });
    const refresh = vi.fn<RefreshFn>().mockResolvedValue({ ...freshTokens(), scopes: [] });
    await expect(provider(refresh).getAccess(uid, LOC, REQ)).resolves.toEqual({
      accessToken: "access-new-1",
      scopes: ["contacts.readonly", "calendars.readonly"],
    });
    expect((await connRef().get()).data()?.scopes).toEqual(["contacts.readonly", "calendars.readonly"]);
  });

  it("treats missing or malformed stored scopes as none", async () => {
    await seed({ expiresAt: Timestamp.fromMillis(clock + HOUR), scopes: "contacts.readonly" });
    await expect(provider(vi.fn<RefreshFn>()).getAccess(uid, LOC, REQ)).resolves.toEqual({
      accessToken: "access-old",
      scopes: [],
    });
    await seed({ expiresAt: Timestamp.fromMillis(clock + HOUR), scopes: ["contacts.readonly", 7] });
    await expect(provider(vi.fn<RefreshFn>()).getAccess(uid, LOC, REQ)).resolves.toMatchObject({
      scopes: ["contacts.readonly"],
    });
  });

  it("maps a missing connection to not_connected, like getAccessToken", async () => {
    await expect(kindOf(provider(vi.fn<RefreshFn>()).getAccess(uid, LOC, REQ))).resolves.toBe("not_connected");
  });
});
