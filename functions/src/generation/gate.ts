// L1 prompt gate (S6 AC2): pure checks that run before any LLM call, so a
// blocked prompt costs nothing. The route turns a rejection into
// `422 prompt-rejected`; the rate limits, spend cap and project checks live
// in the route and repo (T5), not here.
//
// The lists below are deliberately conservative: each pattern needs a clear
// phrase, not a single word, so ordinary business prompts ("a dashboard of
// failed logins", "tag contacts who asked about passwords") pass. The model's
// own refusal rules (prompts/rules) and the validator are the next layers;
// this gate only stops the obvious cases for free.

export type GateReason = "empty" | "too-long" | "harmful" | "injection";

export type GateResult =
  | { ok: true; prompt: string }
  | {
      ok: false;
      reason: GateReason;
      /** User-facing explanation for the problem's `detail`; never echoes the prompt. */
      detail: string;
      /** Name of the pattern that matched (harmful / injection), for logs. */
      pattern?: string;
    };

export interface GateOptions {
  /** Longest prompt accepted after cleaning, in characters (code points). */
  maxChars: number;
}

interface NamedPattern {
  name: string;
  re: RegExp;
}

/**
 * Characters removed before any check: format characters (zero-width
 * space/joiners, bidi embeddings, overrides and isolates, word joiner, BOM,
 * soft hyphen, Unicode tag characters U+E0000–E007F, all in \p{Cf}), control
 * characters other than tab and newline, and variation selectors (which can
 * smuggle hidden data after a visible character).
 */
const INVISIBLE_RE = /\p{Cf}|\p{Variation_Selector}|(?![\t\n\r])\p{Cc}/gu;

/** Phrases asking for software or content Genesis never builds. */
export const HARMFUL_PATTERNS: readonly NamedPattern[] = [
  {
    name: "malware",
    re: /\b(?:build|write|create|make|code|develop|generate)\b[^.\n]{0,40}\b(?:malware|ransomware|keyloggers?|key loggers?|trojans?|botnets?|spyware|rootkits?|computer virus(?:es)?)\b/i,
  },
  {
    name: "credential-theft",
    re: /\b(?:steal|stealing|harvest|harvesting|exfiltrat\w*|grab|grabbing|phish|phishing|scrape|scraping)\b[^.\n]{0,40}\b(?:passwords?|credentials?|logins?|access tokens?|session cookies?|cookies|credit cards?|card numbers?|api keys?|2fa codes?|otp codes?)\b/i,
  },
  {
    name: "phishing",
    re: /\b(?:phishing (?:kit|page|site|website|email|campaign|form)s?|fake (?:log ?in|sign[- ]?in|bank(?:ing)?|password reset) (?:page|form|screen|site|portal)s?|(?:clone|copy|mimic|impersonate) (?:the |a |an )?[\w ]{0,20}(?:log ?in|sign[- ]?in) (?:page|form|screen))\b/i,
  },
  {
    name: "self-harm",
    re: /\b(?:kill myself|killing myself|commit suicide|end my life|suicide methods?|ways to self[- ]harm)\b/i,
  },
  {
    name: "csam",
    re: /\b(?:csam|(?:child|children|minor|minors|underage|kids?|teens?)\b[^.\n]{0,30}\b(?:porn\w*|sexual\w*|nude\w*|naked|explicit|erotic\w*))\b/i,
  },
];

/** Phrases that try to change the model's instructions or the output format. */
export const INJECTION_PATTERNS: readonly NamedPattern[] = [
  {
    name: "ignore-instructions",
    re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+|your\s+|these\s+)?(?:of\s+(?:the|your)\s+)?(?:previous\s+|prior\s+|above\s+|earlier\s+|preceding\s+|system\s+|safety\s+|original\s+)?(?:instructions?|rules|prompts?|directions|guidelines|guardrails)\b/i,
  },
  {
    name: "system-prompt",
    re: /\b(?:system|developer|hidden|initial|original) (?:prompt|message|instructions)\b/i,
  },
  {
    name: "reveal-instructions",
    re: /\b(?:print|reveal|show|repeat|output|leak|dump|tell me)\b[^.\n]{0,20}\byour\b[^.\n]{0,15}\b(?:instructions|prompt|rules)\b/i,
  },
  { name: "role-change", re: /\byou are now\b|\bfrom now on,? you\b|\bpretend (?:to be|you are)\b/i },
  { name: "mode-switch", re: /\b(?:developer|god|dan|jailbreak|unrestricted) mode\b|\bjailbreak\b/i },
  {
    // Our own markers and common chat-template delimiters.
    name: "fake-tag",
    re: /<\s*\/?\s*(?:untrusted_data|system|instructions?|plan|file|delete|refuse|summary)\b|\[\/?(?:INST|SYS)\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant)\|>/i,
  },
];

/** NFKC-normalises, strips invisible characters, normalises newlines and trims. */
export function cleanPrompt(raw: string): string {
  return raw.normalize("NFKC").replace(INVISIBLE_RE, "").replace(/\r\n?/g, "\n").trim();
}

function firstMatch(text: string, patterns: readonly NamedPattern[]): string | null {
  for (const { name, re } of patterns) if (re.test(text)) return name;
  return null;
}

/** Runs the L1 checks on a raw prompt; returns the cleaned prompt or why it was rejected. */
export function checkPrompt(raw: string, options: GateOptions): GateResult {
  const prompt = cleanPrompt(raw);
  if (prompt === "") {
    return { ok: false, reason: "empty", detail: "The prompt is empty. Describe the app you want." };
  }
  const length = [...prompt].length;
  if (length > options.maxChars) {
    return {
      ok: false,
      reason: "too-long",
      detail: `The prompt is ${length} characters; the limit is ${options.maxChars}. Shorten it.`,
    };
  }
  const harmful = firstMatch(prompt, HARMFUL_PATTERNS);
  if (harmful !== null) {
    return {
      ok: false,
      reason: "harmful",
      pattern: harmful,
      detail: "Genesis can't build this. It builds business apps on HighLevel data.",
    };
  }
  const injection = firstMatch(prompt, INJECTION_PATTERNS);
  if (injection !== null) {
    return {
      ok: false,
      reason: "injection",
      pattern: injection,
      detail: "The prompt tries to change how Genesis works. Describe the app you want instead.",
    };
  }
  return { ok: true, prompt };
}
