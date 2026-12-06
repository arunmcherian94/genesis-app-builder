import { describe, expect, it, vi } from "vitest";

import {
  exchangeCode,
  getLocationName,
  HighLevelError,
  refreshToken,
  type FetchFn,
} from "./oauthClient.js";

const CREDS = { clientId: "cid", clientSecret: "csecret", redirectUri: "https://app/cb" };
const TOKEN_URL = "https://hl.test/oauth/token";

// Shape of HighLevel's token response (recorded from their docs).
const TOKEN_BODY = {
  access_token: "at-1",
  token_type: "Bearer",
  expires_in: 86399,
  refresh_token: "rt-1",
  scope: "contacts.readonly calendars.readonly",
  userType: "Location",
  locationId: "loc-1",
  companyId: "co-1",
};

function fakeFetch(status: number, body: unknown) {
  return vi.fn<FetchFn>(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
}

const opts = (fetch: FetchFn) => ({ tokenUrl: TOKEN_URL, apiVersion: "v3", timeoutMs: 1000, fetch });

async function errorOf(p: Promise<unknown>): Promise<HighLevelError> {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HighLevelError);
  return err as HighLevelError;
}

describe("token client", () => {
  it("exchanges a code with a form body and parses the token set", async () => {
    const fetch = fakeFetch(200, TOKEN_BODY);
    const tokens = await exchangeCode("code-1", CREDS, opts(fetch));
    expect(tokens).toEqual({
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresIn: 86399,
      scopes: ["contacts.readonly", "calendars.readonly"],
      userType: "Location",
      locationId: "loc-1",
      companyId: "co-1",
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(TOKEN_URL);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded", Version: "v3" });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      client_id: "cid",
      client_secret: "csecret",
      redirect_uri: "https://app/cb",
      user_type: "Location",
      grant_type: "authorization_code",
      code: "code-1",
    });
  });

  it("refreshes with grant_type=refresh_token", async () => {
    const fetch = fakeFetch(200, TOKEN_BODY);
    await refreshToken("rt-0", CREDS, opts(fetch));
    const init = (fetch.mock.calls[0] as [string, RequestInit])[1];
    expect(init.headers).toMatchObject({ Version: "v3" });
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-0");
  });

  it("400/401 are invalid_grant; 5xx/429/bad body are upstream; never retried", async () => {
    for (const status of [400, 401]) {
      const fetch = fakeFetch(status, { error: "invalid_grant", access_token: "leak" });
      const err = await errorOf(exchangeCode("c", CREDS, opts(fetch)));
      expect(err.kind).toBe("invalid_grant");
      expect(err.status).toBe(status);
      expect(err.message).not.toContain("leak");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    for (const [status, body] of [
      [500, {}],
      [429, {}],
      [200, "not json"],
      [200, { ...TOKEN_BODY, access_token: undefined }],
      [200, { ...TOKEN_BODY, expires_in: "soon" }],
    ] as const) {
      const fetch = fakeFetch(status, body);
      expect((await errorOf(refreshToken("r", CREDS, opts(fetch)))).kind).toBe("upstream");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("400/401 with invalid_client or unauthorized_client are invalid_client (configuration)", async () => {
    for (const status of [400, 401]) {
      for (const error of ["invalid_client", "unauthorized_client"]) {
        const fetch = fakeFetch(status, { error, access_token: "leak" });
        const err = await errorOf(refreshToken("r", CREDS, opts(fetch)));
        expect(err.kind).toBe("invalid_client");
        expect(err.status).toBe(status);
        expect(err.message).not.toContain("leak");
      }
    }
    // HighLevel's real shape (seen live): every rejection is "UnAuthorized!", told apart by the description.
    const hl = (d: string) => fakeFetch(401, { error: "UnAuthorized!", error_description: d });
    const wrongSecret = await errorOf(refreshToken("r", CREDS, opts(hl("Invalid client credentials!"))));
    expect(wrongSecret.kind).toBe("invalid_client");
    expect(wrongSecret.hlDetail).toBe("Invalid client credentials!");
    const deadToken = await errorOf(refreshToken("r", CREDS, opts(hl("Invalid refresh token"))));
    expect(deadToken.kind).toBe("invalid_grant");
    expect(deadToken.hlDetail).toBe("Invalid refresh token");
    // Any other 400/401 body (other code, no code, not JSON) stays invalid_grant.
    for (const body of [{ error: "invalid_request" }, {}, "not json", { error: 7 }]) {
      const err = await errorOf(refreshToken("r", CREDS, opts(fakeFetch(400, body))));
      expect(err.kind, JSON.stringify(body)).toBe("invalid_grant");
    }
  });

  it("network errors and timeouts are upstream", async () => {
    const down = vi.fn<FetchFn>(async () => {
      throw new TypeError("fetch failed");
    });
    expect((await errorOf(exchangeCode("c", CREDS, opts(down)))).kind).toBe("upstream");

    const hang = vi.fn<FetchFn>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );
    const err = await errorOf(exchangeCode("c", CREDS, { ...opts(hang), timeoutMs: 5 }));
    expect(err.kind).toBe("upstream");
    expect(err.message).toMatch(/timed out/);
  });
});

describe("getLocationName", () => {
  const lookup = (fetch: FetchFn) => ({
    apiBaseUrl: "https://hl.test",
    apiVersion: "v3",
    timeoutMs: 1000,
    fetch,
  });

  it("returns location.name with the Version and bearer headers", async () => {
    const fetch = fakeFetch(200, { location: { id: "loc/1", name: "Test Location" } });
    expect(await getLocationName("at-1", "loc/1", lookup(fetch))).toBe("Test Location");
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://hl.test/locations/loc%2F1");
    expect(init.headers).toMatchObject({ Authorization: "Bearer at-1", Version: "v3" });
  });

  it("returns null on any failure", async () => {
    for (const fetch of [
      fakeFetch(403, {}),
      fakeFetch(200, "nope"),
      fakeFetch(200, { location: {} }),
      vi.fn<FetchFn>(async () => {
        throw new TypeError("fetch failed");
      }),
    ]) {
      expect(await getLocationName("at", "loc", lookup(fetch))).toBeNull();
    }
  });
});
