import * as fnLogger from "firebase-functions/logger";

import { redact } from "./redact.js";

export type LogFields = Record<string, unknown>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

// Every field object passes through redact() before it reaches Cloud Logging.
// Error values (e.g. { err }) become { name, message, stack }, redacted.
export const log: Logger = {
  info: (message, fields = {}) => fnLogger.info(message, redact(fields)),
  warn: (message, fields = {}) => fnLogger.warn(message, redact(fields)),
  error: (message, fields = {}) => fnLogger.error(message, redact(fields)),
};
