// Minimal edits of JSON / JSONC client configuration with jsonc-parser: comments, key order and formatting survive.
import { applyEdits, findNodeAtLocation, format, modify, parse, parseTree, printParseErrorCode, type FormattingOptions, type ParseError } from "jsonc-parser";
import { PROFILE_KEY, strRecord } from "./launch.js";

export type ParsedJson = { ok: true; root: Record<string, unknown> } | { ok: false; error: string };

/** Parse a config file. Empty content counts as an empty object (some apps create empty files). */
export function parseConfig(text: string, container: string): ParsedJson {
  if (!text.trim()) return { ok: true, root: {} };
  const errors: ParseError[] = [];
  const root = parse(text, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true }) as unknown;
  if (errors.length) {
    const e = errors[0];
    const line = text.slice(0, e.offset).split("\n").length;
    return { ok: false, error: `JSON 형식 오류 / JSON syntax error: ${printParseErrorCode(e.error)} (line ${line})` };
  }
  if (!root || typeof root !== "object" || Array.isArray(root))
    return { ok: false, error: "최상위가 JSON 객체가 아닙니다 / the top level is not a JSON object" };
  const c = (root as Record<string, unknown>)[container];
  if (c !== undefined && (c === null || typeof c !== "object" || Array.isArray(c)))
    return { ok: false, error: `"${container}"가 객체가 아닙니다 / "${container}" is not an object` };
  return { ok: true, root: root as Record<string, unknown> };
}

export function serverOf(root: Record<string, unknown>, container: string, name: string): unknown {
  const c = root[container];
  if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
  return Object.prototype.hasOwnProperty.call(c, name) ? (c as Record<string, unknown>)[name] : undefined;
}

/** Indentation and line ending of an existing document (2 spaces and LF for new files). */
export function formattingOf(text: string, eol: string): FormattingOptions {
  const m = /\n([ \t]+)["}\]]/.exec(text);
  if (m && m[1].startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol };
  const size = m ? Math.min(Math.max(m[1].length, 1), 8) : 2;
  return { insertSpaces: true, tabSize: size, eol };
}

/**
 * One edit, formatted only where it happened: jsonc-parser's own formatting re-flows the whole line around an insertion
 * (a one-line neighbour entry would be expanded), so the raw edit is applied and then only the changed span plus the
 * whitespace that joins it to its neighbours is formatted. A one-line value that is replaced stays on one line, and a
 * one-line removal (a key inside an inline object) is not re-formatted at all.
 */
function edit(text: string, path: (string | number)[], value: unknown, fmt: FormattingOptions): string {
  let out = text;
  for (const e of modify(text, path, value, {}).sort((a, b) => b.offset - a.offset)) {
    const replaced = out.slice(e.offset, e.offset + e.length);
    out = out.slice(0, e.offset) + e.content + out.slice(e.offset + e.length);
    if (!e.content && !replaced.includes("\n")) continue;
    const keepLines = e.length > 0 && e.content.length > 0 && !replaced.includes("\n");
    let begin = e.offset;
    while (begin > 0 && /\s/.test(out[begin - 1])) begin--;
    // include the neighbouring tokens so that zero-length gaps right at the edges ("{" + new property) are formatted too
    begin = Math.max(0, begin - 1);
    let end = e.offset + e.content.length;
    while (end < out.length && /\s/.test(out[end])) end++;
    end = Math.min(out.length, end + 1);
    out = applyEdits(out, format(out, { offset: begin, length: end - begin }, { ...fmt, keepLines }));
  }
  return out;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface UpsertOptions {
  /** Keys of `want` whose existing value is kept when the entry already exists (e.g. Gemini's timeout). */
  keepExisting?: string[];
  /** Replace the whole entry (new entry, or --force over someone else's). */
  replace?: boolean;
}

/**
 * Set mcp server `name` in `container` to `want`. When an entry exists and `replace` is false only the fields this
 * tool manages change (command, args, type, the profile key of env, …); everything else in the entry stays.
 */
export function upsertServer(text: string, eol: string, container: string, name: string, want: Record<string, unknown>, o: UpsertOptions = {}): string {
  const base = text.trim() ? text : "{}";
  const fmt = formattingOf(base, eol);
  const parsed = parseConfig(base, container);
  if (!parsed.ok) throw new Error(parsed.error);
  const existing = serverOf(parsed.root, container, name);
  let out = base;
  if (o.replace || !existing || typeof existing !== "object" || Array.isArray(existing)) {
    out = edit(out, [container, name], want, fmt);
  } else {
    const cur = existing as Record<string, unknown>;
    for (const [k, v] of Object.entries(want)) {
      if (k === "env") continue;
      if (o.keepExisting?.includes(k) && cur[k] !== undefined) continue;
      if (!sameJson(cur[k], v)) out = edit(out, [container, name, k], v, fmt);
    }
    const wantEnv = strRecord(want.env);
    const curEnv = cur.env && typeof cur.env === "object" && !Array.isArray(cur.env) ? (cur.env as Record<string, unknown>) : null;
    if (!Object.keys(wantEnv).length) {
      if (curEnv) {
        const others = Object.keys(curEnv).filter((k) => k !== PROFILE_KEY);
        out = others.length ? edit(out, [container, name, "env", PROFILE_KEY], undefined, fmt) : edit(out, [container, name, "env"], undefined, fmt);
      } else if (cur.env !== undefined) out = edit(out, [container, name, "env"], undefined, fmt);
    } else if (!curEnv) {
      out = edit(out, [container, name, "env"], wantEnv, fmt);
    } else {
      for (const [k, v] of Object.entries(wantEnv)) if (curEnv[k] !== v) out = edit(out, [container, name, "env", k], v, fmt);
      if (curEnv[PROFILE_KEY] !== undefined && wantEnv[PROFILE_KEY] === undefined) out = edit(out, [container, name, "env", PROFILE_KEY], undefined, fmt);
    }
  }
  return finalNewline(out, text, eol);
}

/** Remove mcp server `name` from `container` (the container itself stays, possibly empty). */
export function removeServer(text: string, eol: string, container: string, name: string): string {
  if (!text.trim()) return text;
  const fmt = formattingOf(text, eol);
  let out = edit(text, [container, name], undefined, fmt);
  // our entry was the last one: drop the container that setup added, so the file reads as it did before (not when it holds a comment)
  const node = findNodeAtLocation(parseTree(out) ?? { type: "null", offset: 0, length: 0 }, [container]);
  if (node?.type === "object" && !node.children?.length && /^\{\s*\}$/.test(out.slice(node.offset, node.offset + node.length)))
    out = edit(out, [container], undefined, fmt);
  return finalNewline(out, text, eol);
}

function finalNewline(out: string, original: string, eol: string): string {
  const wanted = !original.trim() || /\n$/.test(original);
  return wanted && !/\n$/.test(out) ? out + eol : out;
}
