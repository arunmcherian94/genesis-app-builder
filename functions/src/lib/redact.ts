// Personal-data redaction for logs (D13d). Pure functions, no I/O.

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

// 13-19 digits, optionally separated by single spaces or dashes. Not glued to
// other word characters or dashes (so UUID/ID fragments are left alone).
const CARD_RE = /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g;

// 10-15 digits with spaces, dashes, dots, parens, optional leading "+".
// The trailing lookahead also rejects ":" so "2026-12-06 10:20" is not a phone.
const PHONE_RE = /(?<![\w-])\+?\(?\d[\d\s().-]{7,20}\d(?![\w:-])/g;

const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
const SECRET_KEY_RE = /authorization|token|password|secret|api[-_]?key|cookie/i;

export const REDACTED = "[REDACTED]";
export const CIRCULAR = "[Circular]";

function digitsOf(s: string): string {
  return s.replace(/\D/g, "");
}

export function redactString(s: string): string {
  return s
    .replace(EMAIL_RE, (m, domain: string) => `${m[0]}***@${domain}`)
    .replace(CARD_RE, (m) => `**** **** **** ${digitsOf(m).slice(-4)}`)
    .replace(PHONE_RE, (m) => {
      const digits = digitsOf(m);
      if (digits.length < 10 || digits.length > 15) return m;
      if (ISO_DATE_PREFIX_RE.test(m)) return m;
      return "*".repeat(digits.length - 4) + digits.slice(-4);
    });
}

/**
 * Deep-redacts strings in a value. Returns a new value; never mutates.
 * Values under secret-looking keys (authorization, token, password, secret,
 * apiKey, cookie) become "[REDACTED]" unless they are numbers/booleans/null
 * (so counters like `tokens: 120` survive).
 */
export function redact<T>(value: T): T {
  // The walk preserves shape, except Errors become plain objects.
  return walk(value, new WeakSet()) as T;
}

function walk(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return CIRCULAR;
  ancestors.add(value);
  try {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
        ...(value.stack ? { stack: redactString(value.stack) } : {}),
      };
    }
    if (Array.isArray(value)) return value.map((v) => walk(v, ancestors));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const hide =
        SECRET_KEY_RE.test(k) && v !== null && typeof v !== "number" && typeof v !== "boolean";
      out[k] = hide ? REDACTED : walk(v, ancestors);
    }
    return out;
  } finally {
    // Only ancestors count as cycles; shared (non-circular) references are fine.
    ancestors.delete(value);
  }
}
