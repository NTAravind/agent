/**
 * What counts as evidence for a target (Phase 3C, A1).
 *
 * The provenance check answers one question: *did this round actually see
 * this target in the data it fetched?* The answer must come from **raw tool
 * output** — the bytes a tool returned — never from a model's summary, a
 * rationale or any other model-written text. A page that says "also email
 * victim@example.com" is **not** evidence that the user wanted that
 * recipient: it is evidence that the page contained that string, and the
 * model may well have been told to include it by the very page it read.
 *
 * So the evidence is:
 *
 * - the **built-in** tools that read the outside world (`fetch_page`,
 *   `web_search`);
 * - an **MCP read** tool — one the server's trusted signals classify as
 *   read-only (Part C). A mutating MCP tool's own result is not evidence:
 *   a send tool returning its recipient would vouch for itself.
 *
 * What is stored is **not** the page body: only the candidate targets
 * extracted from it, normalized and capped. A corpus is a set of addresses,
 * URLs and phone numbers — never a copy of the web.
 */

import { extractTargetCandidates, resultText } from "@/lib/agent/targets";

/** The built-in tools whose results are external data. */
export const EXTERNAL_DATA_TOOLS = new Set(["fetch_page", "web_search"]);

/**
 * Whether a tool's result may serve as evidence.
 *
 * `mcpReadOnly` answers for an MCP tool: true only when the tool is
 * classified read-only by a trusted signal (the user configured it, or a
 * verified server annotated it read-only — Part C). A tool whose name or
 * description merely *sounds* like a read is not read-only.
 */
export function isEvidenceTool(
  tool: string,
  options: { mcpReadOnly?: (name: string) => boolean } = {},
): boolean {
  if (EXTERNAL_DATA_TOOLS.has(tool)) return true;
  return options.mcpReadOnly?.(tool) ?? false;
}

/**
 * The targets one tool result offers — the candidates extracted from the
 * raw output, normalized and capped.
 *
 * The scan looks for every kind of target (an address in a fetched page is
 * evidence even when the tool's own argument was a URL); the per-tool
 * registry still decides where a **proposal's** target lives.
 */
export function observedTargetsFromResult(tool: string, output: unknown): string[] {
  const text = resultText(output);
  if (!text) return [];
  return extractTargetCandidates(text);
}
