// Entry point read by the Firebase CLI (package.json "main" -> lib/index.js).
// Each export is one deployed function; `api` serves the whole Express app.
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";

import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { firestore, verifyFirebaseIdToken } from "./lib/firebase.js";
import { firestoreRateLimiter } from "./lib/tokenBucket.js";
import { firestoreOAuthRepo } from "./oauth/repo.js";
import { firestoreProjectsRepo } from "./projects/repo.js";

const config = loadConfig();

// Token buckets in rateLimits/{key}, shared by every rate-limited route.
const rateLimiter = firestoreRateLimiter(firestore);

// Secret Manager (deployed) or functions/.secret.local (emulator). Bound to
// `api` below so the runtime injects them; values are read per request, since
// they do not exist at deploy-analysis time.
const hlClientId = defineSecret("HL_CLIENT_ID");
const hlClientSecret = defineSecret("HL_CLIENT_SECRET");

// Applies to every function in this codebase (must run before they are defined).
setGlobalOptions({
  region: config.region,
  timeoutSeconds: config.timeoutSeconds,
  // Cost ceiling under a flood (FUNCTION_MAX_INSTANCES, D34).
  maxInstances: config.maxInstances,
});

export const api = onRequest(
  { secrets: [hlClientId, hlClientSecret] },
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
    projects: { repo: firestoreProjectsRepo(firestore) },
  }),
);
