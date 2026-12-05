/**
 * Target normalization and extraction (Phase 3C, A1).
 *
 * A **target** is an outbound destination: a recipient address, a URL, a
 * phone number. The batch safeguards compare a proposal's targets against
 * the targets the round actually *observed* — so both sides must speak the
 * same language, byte for byte:
 *
 * - **normalization** — lowercase, strip `mailto:`, trim punctuation and
 *   whitespace, normalize phone formats, lowercase a URL's host;
 * - **comparison** — **exact equality** of the normalized values. A
 *   substring match would let `evil-ada@example.com` pass for
 *   `ada@example.com`, and a paraphrase would pass for the address it
 *   paraphrases.
 *
 * The per-tool registry decides *which kind* of target a tool deals with
 * (`send_email` → addresses, `fetch_page` → URLs); the generic fallback
 * covers the tools that are not registered (an MCP tool, say) by looking for
 * every kind.
 *
 * Everything here is pure and bounded: the text scanners cap what they read
 * and what they return, so a huge page cannot blow up the run's state.
 */

/** The kinds of outbound target. */
export type TargetKind = "email" | "url" | "phone";

/**
 * Per-tool target fields: the tools whose outbound target lives somewhere
 * the generic key list would not find it. Tools that are not registered fall
 * back to the generic target keys below.
 */
const TOOL_TARGET_FIELDS: Record<string, readonly string[]> = {
  send_email: ["to", "cc", "bcc"],
  fetch_page: ["url"],
};

/** The generic outbound-target argument keys (the fallback extractor). */
export const TARGET_KEYS = [
  "to",
  "cc",
  "bcc",
  "recipient",
  "email",
  "phone",
  "url",
  "address",
  "target",
] as const;

/** Which kind of target an argument key carries. */
const KEY_KINDS: Record<string, TargetKind> = {
  to: "email",
  cc: "email",
  bcc: "email",
  recipient: "email",
  email: "email",
  address: "email",
  target: "email",
  phone: "phone",
  url: "url",
};

/**
 * The kinds of target a tool deals with — from the per-tool registry, or the
 * generic fallback (every kind) for an unregistered tool.
 */
export function targetKindsFor(tool: string): TargetKind[] {
  const fields = TOOL_TARGET_FIELDS[tool] ?? TARGET_KEYS;
  const kinds = new Set<TargetKind>();
  for (const field of fields) {
    const kind = KEY_KINDS[field];
    if (kind) kinds.add(kind);
  }
  if (kinds.size === 0) return ["email", "url", "phone"];
  return [...kinds];
}

/** The argument fields a tool's targets live in (the per-tool extractor). */
export function targetFieldsFor(tool: string): readonly string[] {
  return TOOL_TARGET_FIELDS[tool] ?? TARGET_KEYS;
}

/** How much text one tool result may contribute to the scan. */
export const MAX_RESULT_SCAN_BYTES = 64 * 1024;

/** How many targets one tool result may contribute. */
export const MAX_TARGETS_PER_RESULT = 100;

/** How many targets one run may observe (the state cap). */
export const MAX_TARGETS_PER_RUN = 500;

/** How many targets the corpus of one root scope may hold. */
export const MAX_CORPUS_TARGETS = 2_000;

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()[\]]+/gi;
const PHONE_RE = /\+?\d[\d\s().-]{6,}\d/g;

/** Trims the punctuation that surrounds an address in prose. */
function trimDecorations(value: string): string {
  return value
    .replace(/^[<("'\[]+/, "")
    .replace(/[>)"'\],.;:!?]+$/, "")
    .trim();
}

/**
 * Normalizes one target for exact comparison.
 *
 * - `mailto:` is stripped, angle brackets and quotes are removed;
 * - trailing prose punctuation is removed;
 * - an address is lowercased whole;
 * - a URL keeps its path and query but gets a lowercased scheme and host
 *   (and loses any embedded credentials — they are never a target);
 * - a phone number keeps its digits and a leading `+`.
 *
 * Returns `null` when nothing usable is left.
 */
export function normalizeTarget(raw: string): string | null {
  let value = trimDecorations(raw.trim());
  if (!value) return null;

  // `mailto:` is a scheme, not part of the address.
  if (/^mailto:/i.test(value)) value = trimDecorations(value.slice("mailto:".length).trim());
  if (!value) return null;

  if (value.includes("@") && !/\s/.test(value)) {
    const email = value.toLowerCase();
    return email.includes("@") && email.split("@").length === 2 ? email : null;
  }

  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      const port = url.port ? `:${url.port}` : "";
      return `${url.protocol.toLowerCase()}//${host}${port}${url.pathname}${url.search}${url.hash}`;
    } catch {
      return value.toLowerCase();
    }
  }

  if (/^\+?[\d\s().-]+$/.test(value)) {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 7) return null;
    return value.trimStart().startsWith("+") ? `+${digits}` : digits;
  }

  return value.toLowerCase();
}

/**
 * Normalizes a list of raw targets, dropping the unusable ones and the
 * duplicates. Order is preserved (first occurrence wins).
 */
export function normalizeTargets(raws: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of raws) {
    const value = normalizeTarget(raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}

/**
 * Extracts the candidate targets of the given kinds from raw text — the
 * evidence a fetched page (or an MCP read result) offers.
 *
 * The scan is bounded (`MAX_RESULT_SCAN_BYTES` of text, at most
 * `MAX_TARGETS_PER_RESULT` candidates) and the result is normalized, so the
 * corpus holds comparable values and never a page body.
 */
export function extractTargetCandidates(
  text: string,
  kinds: readonly TargetKind[] = ["email", "url", "phone"],
): string[] {
  if (!text) return [];
  const bounded = text.slice(0, MAX_RESULT_SCAN_BYTES);
  const found: string[] = [];

  // URLs first: an address inside a URL (user@host) is not a recipient.
  let rest = bounded;
  if (kinds.includes("url") && bounded.includes("://")) {
    for (const match of bounded.matchAll(URL_RE)) {
      found.push(match[0]);
      rest = rest.replace(match[0], " ");
    }
  }
  // The cheap guards keep a pathological page from making the regexes walk
  // the whole scan: no `@` means no address, no digit means no phone.
  if (kinds.includes("email") && rest.includes("@")) {
    for (const match of rest.matchAll(EMAIL_RE)) found.push(match[0]);
  }
  if (kinds.includes("phone") && /\d/.test(rest)) {
    for (const match of rest.matchAll(PHONE_RE)) found.push(match[0]);
  }

  return normalizeTargets(found).slice(0, MAX_TARGETS_PER_RESULT);
}

/** Flattens a tool result into the text the scanner reads. */
export function resultText(output: unknown): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  if (typeof output === "number" || typeof output === "boolean") return String(output);
  try {
    return JSON.stringify(output) ?? "";
  } catch {
    return "";
  }
}
