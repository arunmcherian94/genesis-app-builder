// Checks every request (and JSON response) against openapi.yaml, the API's
// source of truth (D15a). Security runs inside the validator before the body
// is checked, so a request with no token and a bad body gets 401, not 422.
import { readFileSync } from "node:fs";

import * as OpenApiValidator from "express-openapi-validator";
import type { RequestHandler } from "express";
import { parse } from "yaml";

import { previewPassHandler, type PassHandlerOptions } from "../gateway/pass.js";
import { bearerAuthHandler, type VerifyIdToken } from "./auth.js";

// The package does not export its options type from the entry point.
type ApiSpec = Parameters<typeof OpenApiValidator.middleware>[0]["apiSpec"];

/**
 * Reads the spec and replaces its `servers` with "/". The validator takes
 * the path part of each server URL as a base path (`/api`,
 * `/<project>/<region>/api`), but the function sees `/v1/...` with that
 * prefix already stripped. With the real servers, every request would fall
 * outside the base paths and skip validation and auth entirely.
 */
export function loadApiSpec(specPath: string): ApiSpec {
  const doc: unknown = parse(readFileSync(specPath, "utf8"));
  if (typeof doc !== "object" || doc === null || typeof (doc as { openapi?: unknown }).openapi !== "string") {
    throw new Error(`${specPath} is not an OpenAPI document`);
  }
  // Shape checked above; the validator checks the rest (validateApiSpec).
  return { ...doc, servers: [{ url: "/" }] } as unknown as ApiSpec;
}

export interface ValidationOptions {
  specPath: string;
  verifyIdToken: VerifyIdToken;
  /**
   * Verifies preview passes for the gateway. Absent when the gateway isn't
   * mounted (tests that don't exercise it): every pass is then refused (401).
   */
  previewPass?: PassHandlerOptions;
}

export function openApiValidation(options: ValidationOptions): RequestHandler[] {
  return OpenApiValidator.middleware({
    apiSpec: loadApiSpec(options.specPath),
    validateApiSpec: true,
    // Undocumented paths get 404 and wrong methods 405, so no handler can be
    // reached without passing the spec (and its security) first.
    ignoreUndocumented: false,
    validateRequests: {
      // Report every bad field at once. Ajv warns about allErrors with
      // untrusted schemas; ours are our own, and bodies are size-capped.
      allErrors: true,
      allowUnknownQueryParameters: false,
    },
    // D15a: on for JSON endpoints. A mismatch becomes a 500 (logged), so a
    // contract drift is visible instead of silently reaching the client.
    validateResponses: true,
    validateSecurity: {
      // A scheme in the spec without a handler here is a 500 (fails closed).
      handlers: {
        bearerAuth: bearerAuthHandler(options.verifyIdToken),
        // Without the gateway's options, fail closed.
        previewPass: options.previewPass ? previewPassHandler(options.previewPass) : () => Promise.resolve(false),
      },
    },
  });
}
