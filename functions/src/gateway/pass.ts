// The preview pass (D12, S5 AC3): a short-lived HS256 JWT the Genesis page
// hands to a project's generated app, which sends it to the gateway instead
// of any HighLevel token. Signed with PASS_SIGNING_SECRET (Secret Manager).
//
// It binds one user, one project, the project's sub-account, the functions
// the app may call and the project's passVersion (bumping that revokes every
// older pass). Verifying needs no Firestore read; the gateway then checks the
// project and its passVersion itself.
import { randomUUID } from "node:crypto";

import type { Request } from "express";
import { jwtVerify, SignJWT, type JWTPayload } from "jose";

import { parseBearer } from "../middleware/auth.js";

declare module "express-serve-static-core" {
  interface Locals {
    /** Set once a preview pass is verified (gateway routes only). */
    pass?: PassClaims;
  }
}

/** Fixed issuer and audience: a pass is only ever accepted by our own gateway. */
export const PASS_ISSUER = "genesis";
export const PASS_AUDIENCE = "genesis-gateway";
const ALGORITHM = "HS256";

/** HS256 needs a key at least as long as its output (RFC 7518 3.2): 256 bits. */
export const MIN_SECRET_BYTES = 32;

const MS_PER_SECOND = 1000;

/** The claims of a verified pass. */
export interface PassClaims {
  /** The project's owner (uid). */
  sub: string;
  /** Project ID. */
  pid: string;
  /** The project's HighLevel sub-account. */
  loc: string;
  /** Allowed functions, as `resource.operation`. */
  fns: string[];
  /** The project's passVersion when the pass was issued. */
  pv: number;
  /** Random pass ID, logged with every gateway call. */
  jti: string;
  /** Issued at, epoch seconds. */
  iat: number;
  /** Expiry, epoch seconds. */
  exp: number;
}

export interface PassInput {
  uid: string;
  projectId: string;
  locationId: string;
  functions: readonly string[];
  passVersion: number;
}

export interface IssuedPass {
  token: string;
  claims: PassClaims;
}

/**
 * A missing or too-short signing secret: a deployment mistake, not the
 * caller's. `status` makes the validator (and the error mapper) answer 500.
 * The message never contains the secret.
 */
export class PassSecretError extends Error {
  readonly status = 500;
  constructor() {
    super(`PASS_SIGNING_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
    this.name = "PassSecretError";
  }
}

function signingKey(secret: string): Uint8Array {
  const key = new TextEncoder().encode(secret);
  if (key.byteLength < MIN_SECRET_BYTES) throw new PassSecretError();
  return key;
}

/** Signs a pass valid from `nowMs` for `ttlSeconds`. */
export async function issuePass(secret: string, input: PassInput, nowMs: number, ttlSeconds: number): Promise<IssuedPass> {
  const key = signingKey(secret);
  const iat = Math.floor(nowMs / MS_PER_SECOND);
  const claims: PassClaims = {
    sub: input.uid,
    pid: input.projectId,
    loc: input.locationId,
    fns: [...input.functions],
    pv: input.passVersion,
    jti: randomUUID(),
    iat,
    exp: iat + ttlSeconds,
  };
  const token = await new SignJWT({ pid: claims.pid, loc: claims.loc, fns: claims.fns, pv: claims.pv })
    .setProtectedHeader({ alg: ALGORITHM, typ: "JWT" })
    .setSubject(claims.sub)
    .setJti(claims.jti)
    .setIssuedAt(claims.iat)
    .setExpirationTime(claims.exp)
    .setIssuer(PASS_ISSUER)
    .setAudience(PASS_AUDIENCE)
    .sign(key);
  return { token, claims };
}

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** The payload as PassClaims, or null when any claim is missing or of the wrong type. */
function toClaims(p: JWTPayload): PassClaims | null {
  const { sub, pid, loc, fns, pv, jti, iat, exp } = p;
  if (!isString(sub) || !isString(pid) || !isString(loc) || !isString(jti)) return null;
  if (!isInt(pv) || !isInt(iat) || !isInt(exp)) return null;
  if (!Array.isArray(fns) || !fns.every(isString)) return null;
  return { sub, pid, loc, fns: [...fns], pv, jti, iat, exp };
}

/**
 * The pass's claims, or null when it is malformed, signed with another key or
 * algorithm, expired, for another issuer or audience, or missing a claim.
 * Throws PassSecretError (never null) when our own secret is unusable, so a
 * misconfiguration is a logged 500 rather than a flood of silent 401s.
 */
export async function verifyPass(secret: string, token: string, nowMs: number): Promise<PassClaims | null> {
  const key = signingKey(secret);
  try {
    const { payload } = await jwtVerify(token, key, {
      // Pinned: a token claiming `none`, RS256 (a Firebase ID token) or any
      // other algorithm is rejected before its signature is even considered.
      algorithms: [ALGORITHM],
      issuer: PASS_ISSUER,
      audience: PASS_AUDIENCE,
      requiredClaims: ["sub", "jti", "iat", "exp"],
      currentDate: new Date(nowMs),
    });
    return toClaims(payload);
  } catch {
    return null;
  }
}

export interface PassHandlerOptions {
  /** Reads PASS_SIGNING_SECRET (per request: secrets don't exist at deploy analysis). */
  secret: () => string;
  now?: () => number;
}

/**
 * The validator's security handler for `previewPass`. Like bearerAuthHandler:
 * false on any failure (a plain 401), the pass never echoed or logged. On
 * success, `res.locals.pass` holds the claims. No Firestore here: the
 * gateway checks the project and its passVersion.
 */
export function previewPassHandler(options: PassHandlerOptions): (req: Request) => Promise<boolean> {
  const now = options.now ?? Date.now;
  return async (req) => {
    const token = parseBearer(req.headers.authorization);
    if (token === undefined) return false;
    // A PassSecretError propagates: the validator turns its status into a 500.
    const claims = await verifyPass(options.secret(), token, now());
    const res = req.res;
    if (claims === null || res === undefined) return false;
    res.locals.pass = claims;
    return true;
  };
}
