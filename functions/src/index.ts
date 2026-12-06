// Entry point read by the Firebase CLI (package.json "main" -> lib/index.js).
// Each export is one deployed function; `api` serves the whole Express app.
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";

import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { verifyFirebaseIdToken } from "./lib/firebase.js";

const config = loadConfig();

// Applies to every function in this codebase (must run before they are defined).
setGlobalOptions({
  region: config.region,
  timeoutSeconds: config.timeoutSeconds,
  // Cost ceiling under a flood (FUNCTION_MAX_INSTANCES, D34).
  maxInstances: config.maxInstances,
});

export const api = onRequest(createApp(config, { verifyIdToken: verifyFirebaseIdToken }));
