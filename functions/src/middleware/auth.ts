// Bearer-token authentication, run by the OpenAPI validator as the security
// handler for `bearerAuth`. The spec decides which paths need it: a path with
// `security: []` (health) never calls this.
import type { Request, Response } from "express";

declare module "express-serve-static-core" {
  interface Locals {
    /** Set once the ID token is verified. */
    uid?: string;
    email?: string;
  }
}

export interface VerifiedUser {
  uid: string;
  email?: string;
}

/** Checks an ID token; rejects (throws) if it is invalid or expired. */
export type VerifyIdToken = (token: string) => Promise<VerifiedUser>;

// "Bearer" is case-insensitive (RFC 9110 11.1); exactly one token, no spaces in it.
const BEARER_RE = /^bearer +([^\s]+) *$/i;

/** The token from an Authorization header, or undefined if malformed. */
export function parseBearer(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  return BEARER_RE.exec(header)?.[1];
}

/**
 * The validator's security handler. Returns false on any failure, so the
 * validator raises a plain 401; the error mapper then sends a generic detail.
 * The token and the verifier's error message are never echoed or logged.
 */
export function bearerAuthHandler(verify: VerifyIdToken): (req: Request) => Promise<boolean> {
  return async (req) => {
    const token = parseBearer(req.headers.authorization);
    if (token === undefined) return false;
    let user: VerifiedUser;
    try {
      user = await verify(token);
    } catch {
      return false;
    }
    // Express links req.res; it is always set inside a request.
    const res = req.res;
    if (res === undefined || !user.uid) return false;
    res.locals.uid = user.uid;
    if (user.email !== undefined) res.locals.email = user.email;
    return true;
  };
}

/**
 * The verified caller's uid. Only for handlers on paths that require
 * bearerAuth; a missing uid there is a wiring bug, so it throws (-> 500).
 */
export function requireUid(res: Response): string {
  const uid = res.locals.uid;
  if (uid === undefined) throw new Error("requireUid called on an unauthenticated request");
  return uid;
}
