// HighLevel OAuth token endpoint (code exchange, refresh) and the location
// name lookup. Plain fetch with a timeout; `fetch` is injectable so tests use
// recorded responses (no live calls).
//
// Never retried: an authorization code is single-use, and so is a refresh
// token (each refresh returns a new one). A retry after a lost response would
// burn the grant. Error messages carry the status only, never the response
// body (which may echo tokens).

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** Lifetime of the access token, in seconds. */
  expiresIn: number;
  scopes: string[];
  /** "Location" for a sub-account token, "Company" for an agency token. */
  userType: string;
  locationId?: string;
  companyId?: string;
}

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export type FetchFn = typeof fetch;

export interface TokenCallOptions {
  /** config.highLevel.tokenUrl */
  tokenUrl: string;
  /** config.highLevel.apiVersion, sent as the `Version` header. */
  apiVersion: string;
  /** config.highLevel.requestTimeoutMs */
  timeoutMs: number;
  /** Defaults to the global fetch; tests pass recorded responses. */
  fetch?: FetchFn;
}

export interface LocationLookupOptions {
  /** config.highLevel.apiBaseUrl */
  apiBaseUrl: string;
  /** config.highLevel.apiVersion */
  apiVersion: string;
  timeoutMs: number;
  fetch?: FetchFn;
}

/**
 * `invalid_client`: a 400/401 whose OAuth `error` is `invalid_client` or
 * `unauthorized_client`, i.e. our client ID/secret (configuration) is wrong;
 * the grant itself may be fine, so the connection must not be marked broken.
 * `invalid_grant`: any other 400/401, HighLevel refused the code or refresh
 * token; the user must connect again. `upstream`: anything else (5xx, 429,
 * network, timeout, unreadable body); the grant may still be good.
 */
export type HighLevelErrorKind = "invalid_client" | "invalid_grant" | "upstream";

/** OAuth `error` codes (RFC 6749 §5.2) that mean our client credentials are at fault. */
const CLIENT_ERROR_CODES = new Set(["invalid_client", "unauthorized_client"]);
/** HighLevel's description for a wrong client ID or secret (live: "Invalid client credentials!"). */
const CLIENT_DETAIL_RE = /client credentials/i;

/** The OAuth `error` code of a token-endpoint error body, if it has one. */
function oauthErrorCode(text: string): string | undefined {
  try {
    const json: unknown = JSON.parse(text);
    const code = (json as { error?: unknown } | null)?.error;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Longest HighLevel error description kept for logs. */
const MAX_HL_DETAIL_LENGTH = 120;

/**
 * HighLevel's own explanation of a rejected token request (`error_description`, e.g.
 * "Authorization code not found"), for logs. Its `error` field is not standard OAuth
 * ("UnAuthorized!" for every 401, seen live), so the description is what tells failures apart.
 * It never carries tokens or the code; truncated anyway.
 */
function oauthErrorDescription(text: string): string | undefined {
  try {
    const json = JSON.parse(text) as { error_description?: unknown; message?: unknown } | null;
    const d = json?.error_description ?? json?.message;
    return typeof d === "string" ? d.slice(0, MAX_HL_DETAIL_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

export class HighLevelError extends Error {
  readonly kind: HighLevelErrorKind;
  readonly status: number | undefined;
  /** HighLevel's error description, when it sent one (safe to log). */
  readonly hlDetail: string | undefined;

  constructor(kind: HighLevelErrorKind, message: string, status?: number, hlDetail?: string) {
    super(message);
    this.name = "HighLevelError";
    this.kind = kind;
    this.status = status;
    this.hlDetail = hlDetail;
  }
}

export function exchangeCode(
  code: string,
  creds: OAuthCredentials,
  opts: TokenCallOptions,
): Promise<TokenSet> {
  return tokenRequest({ grant_type: "authorization_code", code }, creds, opts);
}

export function refreshToken(
  token: string,
  creds: OAuthCredentials,
  opts: TokenCallOptions,
): Promise<TokenSet> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: token }, creds, opts);
}

async function tokenRequest(
  grant: Record<string, string>,
  creds: OAuthCredentials,
  opts: TokenCallOptions,
): Promise<TokenSet> {
  // Form-urlencoded per HighLevel's reference page; user_type=Location asks
  // for a sub-account token (S3 P4, to verify live).
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    redirect_uri: creds.redirectUri,
    user_type: "Location",
    ...grant,
  });

  // The timeout covers reading the body too, not just the headers.
  let status: number;
  let text: string;
  try {
    ({ status, text } = await withTimeout(opts.timeoutMs, async (signal) => {
      const res = await (opts.fetch ?? fetch)(opts.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          Version: opts.apiVersion,
        },
        body: body.toString(),
        signal,
      });
      return { status: res.status, text: await res.text() };
    }));
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "AbortError";
    throw new HighLevelError("upstream", timedOut ? "token request timed out" : "token request failed");
  }

  if (status === 400 || status === 401) {
    const code = oauthErrorCode(text);
    const detail = oauthErrorDescription(text);
    // HighLevel sends `error: "UnAuthorized!"` for every rejection (seen live, 7 Dec), so its
    // description is what identifies our own bad credentials ("Invalid client credentials!").
    if ((code !== undefined && CLIENT_ERROR_CODES.has(code)) || CLIENT_DETAIL_RE.test(detail ?? "")) {
      throw new HighLevelError("invalid_client", `token request rejected (${status})`, status, detail);
    }
    throw new HighLevelError("invalid_grant", `token request rejected (${status})`, status, detail);
  }
  if (status < 200 || status >= 300) {
    throw new HighLevelError("upstream", `token request failed (${status})`, status);
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HighLevelError("upstream", "token response is not JSON", status);
  }
  const tokens = parseTokenSet(json);
  if (tokens === undefined) {
    throw new HighLevelError("upstream", "token response is missing fields", status);
  }
  return tokens;
}

function parseTokenSet(json: unknown): TokenSet | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const { access_token, refresh_token, expires_in, scope, userType, locationId, companyId } =
    json as Record<string, unknown>;
  if (typeof access_token !== "string" || access_token === "") return undefined;
  if (typeof refresh_token !== "string" || refresh_token === "") return undefined;
  if (typeof expires_in !== "number" || !Number.isFinite(expires_in) || expires_in <= 0) return undefined;
  if (typeof userType !== "string") return undefined;

  const tokens: TokenSet = {
    accessToken: access_token,
    refreshToken: refresh_token,
    expiresIn: expires_in,
    // HighLevel sends scopes space-separated.
    scopes: typeof scope === "string" ? scope.split(/\s+/).filter((s) => s !== "") : [],
    userType,
  };
  if (typeof locationId === "string" && locationId !== "") tokens.locationId = locationId;
  if (typeof companyId === "string" && companyId !== "") tokens.companyId = companyId;
  return tokens;
}

/**
 * The sub-account's display name, or null on any failure (S3 P5): the name is
 * cosmetic, so a failed lookup must not fail the connect. One attempt only:
 * it keeps the callback fast, and null is a fine fallback.
 */
export async function getLocationName(
  accessToken: string,
  locationId: string,
  opts: LocationLookupOptions,
): Promise<string | null> {
  try {
    const json = await withTimeout(opts.timeoutMs, async (signal) => {
      const res = await (opts.fetch ?? fetch)(
        `${opts.apiBaseUrl}/locations/${encodeURIComponent(locationId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Version: opts.apiVersion,
            Accept: "application/json",
          },
          signal,
        },
      );
      return res.ok ? ((await res.json()) as unknown) : null;
    });
    const name = (json as { location?: { name?: unknown } } | null)?.location?.name;
    return typeof name === "string" && name.trim() !== "" ? name : null;
  } catch {
    return null;
  }
}

async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
