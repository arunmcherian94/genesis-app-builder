// Entry point read by the Firebase CLI (package.json "main" -> lib/index.js).
// Each export is one deployed function; `api` serves the whole Express app.
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";

import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { firestoreFilesRepo } from "./files/repo.js";
import { firestoreGatewayRepo } from "./gateway/repo.js";
import { anthropicLlmClient, type LlmClient } from "./generation/llm.js";
import { firestoreGenerationRepo } from "./generation/repo.js";
import { refreshToken } from "./highlevel/oauthClient.js";
import { firestore, verifyFirebaseIdToken } from "./lib/firebase.js";
import { firestoreRateLimiter } from "./lib/tokenBucket.js";
import { createTokenProvider, type TokenProvider } from "./oauth/refresh.js";
import { firestoreOAuthRepo } from "./oauth/repo.js";
import { firestoreProjectsRepo } from "./projects/repo.js";
import { firestoreSnapshotsRepo } from "./snapshots/repo.js";

const config = loadConfig();

// Token buckets in rateLimits/{key}, shared by every rate-limited route.
const rateLimiter = firestoreRateLimiter(firestore);

// Secret Manager (deployed) or functions/.secret.local (emulator). Bound to
// `api` below so the runtime injects them; values are read per request, since
// they do not exist at deploy-analysis time.
const hlClientId = defineSecret("HL_CLIENT_ID");
const hlClientSecret = defineSecret("HL_CLIENT_SECRET");
// Signs preview passes (HS256, at least 32 bytes).
const passSigningSecret = defineSecret("PASS_SIGNING_SECRET");
// Anthropic API key for the generation calls (S6).
const anthropicApiKey = defineSecret("ANTHROPIC_API_KEY");

const projectsRepo = firestoreProjectsRepo(firestore);
const gatewayRepo = firestoreGatewayRepo(firestore);
const accessProvider = {
  getAccess: (uid: string, locationId: string, requestId: string) => tokens().getAccess(uid, locationId, requestId),
};

// The model client, built on the first generation: the secret's value only
// exists at run time, never at deploy analysis.
let llmClient: LlmClient | undefined;
function llm(): LlmClient {
  llmClient ??= anthropicLlmClient(anthropicApiKey.value(), { maxRetries: config.generation.llmStartRetries });
  return llmClient;
}

// HighLevel access tokens with single-flight refresh. Built on first use:
// it needs the Firestore client, which must not initialise at import.
let tokenProvider: TokenProvider | undefined;
function tokens(): TokenProvider {
  tokenProvider ??= createTokenProvider({
    db: firestore(),
    refresh: (token) =>
      refreshToken(
        token,
        {
          clientId: hlClientId.value(),
          clientSecret: hlClientSecret.value(),
          redirectUri: config.highLevel.redirectUri,
        },
        {
          tokenUrl: config.highLevel.tokenUrl,
          apiVersion: config.highLevel.apiVersion,
          timeoutMs: config.highLevel.requestTimeoutMs,
        },
      ),
    skewSeconds: config.highLevel.tokenRefreshSkewSeconds,
    lockSeconds: config.highLevel.refreshLockSeconds,
  });
  return tokenProvider;
}

// Applies to every function in this codebase (must run before they are defined).
setGlobalOptions({
  region: config.region,
  timeoutSeconds: config.timeoutSeconds,
  memory: config.memory,
  // Cost ceiling under a flood (FUNCTION_MAX_INSTANCES, D34).
  maxInstances: config.maxInstances,
});

// Streaming: a 2nd-gen function (Cloud Run) sends each res.write as it
// happens. The function timeout (FUNCTION_TIMEOUT_SECONDS, default 540 s)
// must stay above the whole generation run (GENERATION_TIMEOUT_MS, default
// 360 s) plus the save.
export const api = onRequest(
  { secrets: [hlClientId, hlClientSecret, passSigningSecret, anthropicApiKey] },
  createApp(config, {
    verifyIdToken: verifyFirebaseIdToken,
    oauth: {
      repo: firestoreOAuthRepo(firestore),
      secrets: () => ({
        clientId: hlClientId.value(),
        clientSecret: hlClientSecret.value(),
      }),
      rateLimiter,
    },
    projects: { repo: projectsRepo },
    files: { repo: firestoreFilesRepo(firestore) },
    snapshots: { repo: firestoreSnapshotsRepo(firestore) },
    gateway: {
      projects: projectsRepo,
      repo: gatewayRepo,
      tokens: accessProvider,
      rateLimiter,
      passSecret: () => passSigningSecret.value(),
    },
    generation: {
      repo: firestoreGenerationRepo(firestore),
      locations: gatewayRepo,
      rateLimiter,
      llm,
      tokens: accessProvider,
    },
  }),
);
