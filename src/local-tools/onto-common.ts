// Shared helpers of the bulc_onto_* tools: results with readable text + structuredContent, error mapping, argument
// reading with clear argument errors, and formatting that keeps pack text (data) on one line.
import type { Graph } from "../ontology/graph.js";
import { asText, clipLine, nameText, oneLine } from "../ontology/text.js";
import { OntologyError, type Issue } from "../ontology/types.js";
import { cleanIssue } from "../ontology/validate.js";
import type { ToolResult } from "../results.js";

/** First sentence of every bulc_onto_* description. */
export const ONTO_PREFIX = "Domain ontology packs (sprinkler codes, clauses, design rules, products, cases) — not the app model ontology (onto_*).";

export const writeHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function result(body: string, structured: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: "text", text: body }], structuredContent: structured, ...(isError ? { isError: true } : {}) };
}

/** What a failed file operation most likely means, and what the user can do about it. */
function fileHint(msg: string): string {
  if (/\b(EPERM|EBUSY)\b/.test(msg))
    return (
      " — 다른 프로그램(편집기, 동기화 클라이언트, 백신)이 파일을 열고 있거나 폴더에 쓸 수 없습니다. 그 프로그램을 닫고 다시 시도하고, " +
      "폴더가 읽기 전용이면 BULC_MCP_ONTOLOGY_DIR 로 쓸 수 있는 폴더를 지정하십시오 / the file or folder is in use by another program " +
      "(editor, sync client, antivirus) or cannot be written: close that program and try again; if the folder is read-only, set " +
      "BULC_MCP_ONTOLOGY_DIR to a writable folder"
    );
  if (/\bEACCES\b/.test(msg)) return " — 폴더에 쓸 권한이 없습니다. BULC_MCP_ONTOLOGY_DIR 로 쓸 수 있는 폴더를 지정하십시오 / no permission to write there: set BULC_MCP_ONTOLOGY_DIR to a writable folder";
  if (/\bENOSPC\b/.test(msg)) return " — 디스크 공간이 부족합니다 / the disk is full";
  if (/\bENAMETOOLONG\b/.test(msg)) return " — 경로가 너무 깁니다 / the path is too long: use a shorter pack id or module name, or a shorter BULC_MCP_ONTOLOGY_DIR";
  return "";
}

/**
 * An error message as printed: the message's own lines are kept (a heading and one "- …" line per finding), but every
 * line is made one line and clipped, so pack text quoted inside a message cannot start a line of its own.
 */
export function errorText(msg: unknown, maxLines = 60): string {
  const lines = asText(msg)
    .split(/\r\n|\n/)
    .map((l) => clipLine(l, 1200))
    .filter(Boolean);
  return (lines.length > maxLines ? [...lines.slice(0, maxLines), `… +${lines.length - maxLines}`] : lines).join("\n");
}

export function errorResult(err: unknown): ToolResult {
  if (err instanceof OntologyError) {
    const msg = errorText(err.message);
    return result(msg, { error: msg, ...(err.issues.length ? { issues: err.issues.map(cleanIssue) } : {}) }, true);
  }
  const msg = clipLine(err instanceof Error ? err.message : asText(err), 1200);
  return result(`ontology error: ${msg}${fileHint(msg)}`, { error: msg }, true);
}

/** Run a tool body; ontology, argument and file errors become isError results with a readable message. */
export async function guard(fn: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    return errorResult(err);
  }
}

// ── arguments ─────────────────────────────────────────────────────────
// Clients sometimes send a number for an id, a comma list for an array or "no" for false. These helpers accept the
// harmless forms and refuse the rest with an argument error that names the argument (never its content).

const kindOf = (v: unknown): string => (Array.isArray(v) ? "a list" : v === null ? "null" : typeof v === "object" ? "an object" : `a ${typeof v}`);

const argError = (name: string, want: string, v: unknown) => new OntologyError(`argument ${name} must be ${want}, not ${kindOf(v)} / ${name} 인자 형식이 맞지 않습니다`);

/** A text argument: strings (trimmed; empty → undefined) and finite numbers. */
export function textArg(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  throw argError(key, "a string", v);
}

/** A yes/no argument: booleans, "true"/"false", "yes"/"no", "1"/"0", 1/0. */
export function boolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  if (v === 1 || v === 0) return v === 1;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "yes", "1", "on"].includes(s)) return true;
    if (["false", "no", "0", "off"].includes(s)) return false;
    if (!s) return undefined;
  }
  throw argError(key, "true or false", v);
}

/** An integer argument clamped to [min, max]: numbers and numeric strings. */
export function intArg(args: Record<string, unknown>, key: string, min: number, max: number, dflt: number): number {
  const v = args[key];
  if (v === undefined || v === null || v === "") return dflt;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw argError(key, `a whole number ${min}–${max}`, v);
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** A list argument: arrays of strings / numbers, or one comma-separated string. */
export function listArg(args: Record<string, unknown>, key: string): string[] {
  const v = args[key];
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return strList(v);
  if (Array.isArray(v)) {
    if (v.some((x) => typeof x !== "string" && !(typeof x === "number" && Number.isFinite(x)))) throw argError(key, "a list of strings", v.find((x) => typeof x !== "string"));
    return strList(v);
  }
  throw argError(key, "a list of strings", v);
}

/** An object argument: objects, or a JSON object sent as a string. */
export function objArg(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string" && v.trim().startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(v);
    } catch {
      throw new OntologyError(`argument ${key} must be an object; the text sent is not valid JSON / ${key} 인자는 객체여야 합니다`);
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  }
  throw argError(key, "an object", v);
}

export const strList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map((x) => String(x).trim()).filter(Boolean)
    : typeof v === "string" && v.trim()
      ? v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

// ── formatting (pack text is data: one line, clipped) ─────────────────

export const clip = (s: unknown, n: number): string => clipLine(s, n);

export { oneLine };

export function fmtValue(v: unknown, max = 120): string {
  let s: string;
  try {
    s = typeof v === "object" && v !== null ? (JSON.stringify(v) ?? "") : asText(v);
  } catch {
    s = asText(v);
  }
  return clipLine(s, max);
}

export function fmtIssues(issues: Issue[], max = 15): string[] {
  const out = issues.slice(0, max).map((i) => `  ${oneLine(`${i.level === "error" ? "ERROR" : "warn "} [${i.code}] ${i.file ?? ""}${i.line ? `:${i.line}` : ""} ${i.id ?? ""} ${i.message}`).replace(/\s+/g, " ")}`);
  if (issues.length > max) out.push(`  … +${issues.length - max}`);
  return out;
}

export const statusTag = (g: Graph, status: string | undefined | null) =>
  status ? `[${nameText(status)}${g.statusText(status) ? `: ${clipLine(g.statusText(status).split(" / ")[0], 120)}` : ""}]` : "[출처 상태 없음 / no source status]";

export { nameText };

/** " [user pack: a, b]" when any of the packs is not built-in — marks text that comes from the user's own packs. */
export function userTag(g: Graph, packs: readonly string[]): string {
  const user = g.userPacks([...packs]);
  return user.length ? ` [user pack: ${user.map(oneLine).join(", ")}]` : "";
}

/** userTag for one node id (nothing for ids that are not defined). */
export const nodeTag = (g: Graph, id: string): string => userTag(g, g.nodes.get(id)?.packs ?? []);
