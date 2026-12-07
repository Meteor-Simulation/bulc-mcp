// Text-level editing of one [mcp_servers.<name>] table (and its sub-tables) in a Codex / ChatGPT config.toml.
//
// The file is split into statements (table headers, key/value pairs including multi-line arrays and strings, and
// trivia = blank and comment lines) whose raw texts concatenate back to the exact input. Only the statements of our
// table are rewritten; every other byte of the file stays as it was.
import { PROFILE_KEY } from "./launch.js";

export class TomlError extends Error {}

export interface Stmt {
  kind: "header" | "kv" | "trivia";
  start: number;
  end: number;
  /** header: table path */
  path?: string[];
  /** header: [[array of tables]] */
  array?: boolean;
  /** kv: dotted key */
  key?: string[];
  value?: unknown;
}

const lineOf = (text: string, i: number) => text.slice(0, i).split("\n").length;
const fail = (text: string, i: number, msg: string): never => {
  throw new TomlError(`TOML 형식 오류 / TOML syntax error (line ${lineOf(text, i)}): ${msg}`);
};

function skipWs(t: string, i: number): number {
  while (i < t.length && (t[i] === " " || t[i] === "\t")) i++;
  return i;
}

/** Skip whitespace, newlines and comments (inside arrays / inline tables). */
function skipWsNl(t: string, i: number): number {
  for (;;) {
    i = skipWs(t, i);
    if (t[i] === "\n" || t[i] === "\r") i++;
    else if (t[i] === "#") while (i < t.length && t[i] !== "\n") i++;
    else return i;
  }
}

/** End of the line starting at i: index after the newline (or text length). */
function lineEnd(t: string, i: number): number {
  const nl = t.indexOf("\n", i);
  return nl < 0 ? t.length : nl + 1;
}

function decodeEscape(t: string, i: number): { ch: string; next: number } {
  const c = t[i + 1];
  const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
  if (c in simple) return { ch: simple[c], next: i + 2 };
  const len = c === "u" ? 4 : c === "U" ? 8 : c === "x" ? 2 : 0;
  if (len) {
    const hex = t.slice(i + 2, i + 2 + len);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) fail(t, i, "bad unicode escape");
    return { ch: String.fromCodePoint(parseInt(hex, 16)), next: i + 2 + len };
  }
  return fail(t, i, `bad escape \\${c ?? ""}`);
}

function readBasic(t: string, i: number): { end: number; value: string } {
  let j = i + 1;
  let s = "";
  while (j < t.length) {
    const c = t[j];
    if (c === '"') return { end: j + 1, value: s };
    if (c === "\n" || c === "\r") break;
    if (c === "\\") {
      const e = decodeEscape(t, j);
      s += e.ch;
      j = e.next;
    } else {
      s += c;
      j++;
    }
  }
  return fail(t, i, "unterminated string");
}

function readLiteral(t: string, i: number): { end: number; value: string } {
  const j = t.indexOf("'", i + 1);
  const nl = t.slice(i + 1, j < 0 ? undefined : j).search(/[\r\n]/);
  if (j < 0 || nl >= 0) fail(t, i, "unterminated literal string");
  return { end: j + 1, value: t.slice(i + 1, j) };
}

function readMultiBasic(t: string, i: number): { end: number; value: string } {
  let j = i + 3;
  if (t[j] === "\r" && t[j + 1] === "\n") j += 2;
  else if (t[j] === "\n") j++;
  let s = "";
  while (j < t.length) {
    if (t.startsWith('"""', j)) {
      let k = j + 3;
      while (t[k] === '"' && k - j < 5) k++;
      return { end: k, value: s + '"'.repeat(k - j - 3) };
    }
    if (t[j] === "\\") {
      // line-ending backslash: trim whitespace and newlines up to the next non-blank character
      const m = /^\\[ \t]*\r?\n[\s]*/.exec(t.slice(j));
      if (m) {
        j += m[0].length;
        continue;
      }
      const e = decodeEscape(t, j);
      s += e.ch;
      j = e.next;
      continue;
    }
    s += t[j++];
  }
  return fail(t, i, "unterminated multi-line string");
}

function readMultiLiteral(t: string, i: number): { end: number; value: string } {
  let j = i + 3;
  if (t[j] === "\r" && t[j + 1] === "\n") j += 2;
  else if (t[j] === "\n") j++;
  const close = t.indexOf("'''", j);
  if (close < 0) fail(t, i, "unterminated multi-line literal string");
  let k = close + 3;
  while (t[k] === "'" && k - close < 5) k++;
  return { end: k, value: t.slice(j, close) + "'".repeat(k - close - 3) };
}

function readKey(t: string, i: number): { end: number; key: string[] } {
  const key: string[] = [];
  for (;;) {
    i = skipWs(t, i);
    if (t[i] === '"') {
      const r = readBasic(t, i);
      key.push(r.value);
      i = r.end;
    } else if (t[i] === "'") {
      const r = readLiteral(t, i);
      key.push(r.value);
      i = r.end;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(t.slice(i, i + 256));
      if (!m) fail(t, i, "expected a key");
      key.push(m![0]);
      i += m![0].length;
    }
    i = skipWs(t, i);
    if (t[i] === ".") {
      i++;
      continue;
    }
    return { end: i, key };
  }
}

function readValue(t: string, i: number): { end: number; value: unknown } {
  const c = t[i];
  if (t.startsWith('"""', i)) return readMultiBasic(t, i);
  if (t.startsWith("'''", i)) return readMultiLiteral(t, i);
  if (c === '"') return readBasic(t, i);
  if (c === "'") return readLiteral(t, i);
  if (c === "[") {
    const arr: unknown[] = [];
    let j = skipWsNl(t, i + 1);
    while (t[j] !== "]") {
      if (j >= t.length) fail(t, i, "unterminated array");
      const v = readValue(t, j);
      arr.push(v.value);
      j = skipWsNl(t, v.end);
      if (t[j] === ",") j = skipWsNl(t, j + 1);
      else if (t[j] !== "]") fail(t, j, "expected , or ] in array");
    }
    return { end: j + 1, value: arr };
  }
  if (c === "{") {
    const obj: Record<string, unknown> = {};
    let j = skipWsNl(t, i + 1);
    while (t[j] !== "}") {
      if (j >= t.length) fail(t, i, "unterminated inline table");
      const k = readKey(t, j);
      j = skipWs(t, k.end);
      if (t[j] !== "=") fail(t, j, "expected = in inline table");
      const v = readValue(t, skipWs(t, j + 1));
      setPath(obj, k.key, v.value);
      j = skipWsNl(t, v.end);
      if (t[j] === ",") j = skipWsNl(t, j + 1);
      else if (t[j] !== "}") fail(t, j, "expected , or } in inline table");
    }
    return { end: j + 1, value: obj };
  }
  // scalar: number, boolean, date/time (a date may contain one space before the time)
  const m = /^(?:\d{4}-\d{2}-\d{2}[ Tt]\d{2}:\d{2}[^\s,\]}#]*|[^\s,\]}#]+)/.exec(t.slice(i, i + 128));
  if (!m) return fail(t, i, "expected a value");
  const raw = m[0];
  let value: unknown = raw;
  if (raw === "true") value = true;
  else if (raw === "false") value = false;
  else if (/^[+-]?(\d[\d_]*)(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(raw)) value = Number(raw.replace(/_/g, ""));
  return { end: i + raw.length, value };
}

function setPath(obj: Record<string, unknown>, key: string[], value: unknown): void {
  let o = obj;
  for (const k of key.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== "object" || Array.isArray(o[k])) o[k] = {};
    o = o[k] as Record<string, unknown>;
  }
  o[key[key.length - 1]] = value;
}

/** Split a TOML document into statements. Throws TomlError on malformed input. */
export function scanToml(t: string): Stmt[] {
  const out: Stmt[] = [];
  let i = 0;
  const endStatement = (j: number): number => {
    j = skipWs(t, j);
    if (t[j] === "#") while (j < t.length && t[j] !== "\n" && t[j] !== "\r") j++;
    if (t[j] === "\r" && t[j + 1] === "\n") return j + 2;
    if (t[j] === "\n") return j + 1;
    if (j >= t.length) return j;
    return fail(t, j, "unexpected text after a value");
  };
  while (i < t.length) {
    const start = i;
    const j = skipWs(t, i);
    const c = t[j];
    if (j >= t.length || c === "\n" || c === "\r" || c === "#") {
      i = lineEnd(t, j);
      out.push({ kind: "trivia", start, end: i });
      continue;
    }
    if (c === "[") {
      const array = t[j + 1] === "[";
      const k = readKey(t, j + (array ? 2 : 1));
      const close = array ? "]]" : "]";
      if (!t.startsWith(close, k.end)) fail(t, k.end, `expected ${close}`);
      i = endStatement(k.end + close.length);
      out.push({ kind: "header", start, end: i, path: k.key, array });
      continue;
    }
    const k = readKey(t, j);
    if (t[k.end] !== "=") fail(t, k.end, "expected =");
    const v = readValue(t, skipWs(t, k.end + 1));
    i = endStatement(v.end);
    out.push({ kind: "kv", start, end: i, key: k.key, value: v.value });
  }
  return out;
}

// ── our table ───────────────────────────────────────────────────────────────────────────────────────────

interface Section {
  /** index of the header statement */
  h: number;
  /** index after the last statement of the section, trailing blank / comment lines excluded */
  endTrim: number;
  /** index of the next header (or the statement count) */
  endFull: number;
  path: string[];
}

function allSections(st: Stmt[]): Section[] {
  const heads = st.map((s, i) => (s.kind === "header" ? i : -1)).filter((i) => i >= 0);
  return heads.map((h, n) => {
    const endFull = n + 1 < heads.length ? heads[n + 1] : st.length;
    let endTrim = endFull;
    while (endTrim - 1 > h && st[endTrim - 1].kind === "trivia") endTrim--;
    return { h, endTrim, endFull, path: st[h].path! };
  });
}

const isOurs = (p: string[], name: string) => p.length >= 2 && p[0] === "mcp_servers" && p[1] === name;

/** Forms of our server this tool does not rewrite (inline tables, dotted keys, arrays of tables): a message, or null. */
function unsupportedForm(st: Stmt[], name: string): string | null {
  const firstHead = st.findIndex((s) => s.kind === "header");
  const rootEnd = firstHead < 0 ? st.length : firstHead;
  const msg = `[mcp_servers.${name}]가 이 도구가 고치지 않는 형태(인라인 표·점 표기 키·표 배열)로 적혀 있습니다. 파일에서 직접 고치거나 --name으로 다른 이름을 쓰세요. / The "${name}" server is written in a form this tool does not edit (inline table, dotted keys or array of tables); edit the file by hand or use another --name.`;
  for (let i = 0; i < rootEnd; i++) {
    const k = st[i].key;
    if (st[i].kind === "kv" && k && k[0] === "mcp_servers" && (k.length === 1 ? !!(st[i].value as Record<string, unknown>)?.[name] : k[1] === name)) return msg;
  }
  for (const s of allSections(st)) {
    const head = st[s.h];
    if (head.array && head.path!.length >= 2 && head.path![0] === "mcp_servers" && head.path![1] === name) return msg;
    if (!head.array && head.path!.length === 1 && head.path![0] === "mcp_servers")
      for (let i = s.h + 1; i < s.endFull; i++) if (st[i].kind === "kv" && st[i].key![0] === name) return msg;
  }
  return null;
}

export interface TomlServer {
  present: boolean;
  entry: Record<string, unknown>;
  unsupported: string | null;
}

/** Read [mcp_servers.<name>] (with sub-tables) as an object. */
export function readServer(text: string, name: string): TomlServer {
  const st = scanToml(text);
  const unsupported = unsupportedForm(st, name);
  const entry: Record<string, unknown> = {};
  const secs = allSections(st).filter((s) => !st[s.h].array && isOurs(s.path, name));
  for (const s of secs) {
    const base = s.path.slice(2);
    for (let i = s.h + 1; i < s.endFull; i++) if (st[i].kind === "kv") setPath(entry, [...base, ...st[i].key!], st[i].value);
  }
  return { present: secs.length > 0 || unsupported !== null, entry, unsupported };
}

export function tomlString(s: string): string {
  // literal strings keep Windows paths readable: 'C:\Tools\node.exe'
  if (!/['\u0000-\u001f\u007f]/.test(s)) return `'${s}'`;
  const esc = s.replace(/[\\"\u0000-\u001f\u007f]/g, (c) => {
    const m: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };
    return m[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
  return `"${esc}"`;
}

export const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

export interface CodexEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  startup_timeout_sec: number;
  tool_timeout_sec: number;
}

/** Contiguous groups of our sections (only blank / comment lines between them) as [first, last] section pairs. */
function groups(st: Stmt[], secs: Section[]): Section[][] {
  const out: Section[][] = [];
  for (const s of secs) {
    const g = out[out.length - 1];
    const prev = g?.[g.length - 1];
    if (prev && st.slice(prev.endTrim, s.h).every((x) => x.kind === "trivia")) g.push(s);
    else out.push([s]);
  }
  return out;
}

const isBlank = (text: string, s: Stmt | undefined) => !!s && s.kind === "trivia" && !text.slice(s.start, s.end).trim();

/** Remove [start,end) plus one adjacent blank line (the one before, else the one after). */
function cut(text: string, st: Stmt[], first: number, lastExcl: number): { start: number; end: number } {
  let start = st[first].start;
  let end = st[lastExcl - 1].end;
  if (isBlank(text, st[first - 1])) start = st[first - 1].start;
  else if (isBlank(text, st[lastExcl])) end = st[lastExcl].end;
  return { start, end };
}

/** Add or update [mcp_servers.<name>]; keys this tool does not manage (and comments) inside the table are kept. */
export function upsertServer(text: string, eol: string, name: string, want: CodexEntry): string {
  const st = scanToml(text);
  const bad = unsupportedForm(st, name);
  if (bad) throw new TomlError(bad);
  const raw = (s: Stmt) => {
    const r = text.slice(s.start, s.end);
    return /\n$/.test(r) ? r : r + eol;
  };
  const secs = allSections(st).filter((s) => !st[s.h].array && isOurs(s.path, name));
  const main = secs.find((s) => s.path.length === 2);
  const envSec = secs.find((s) => s.path.length === 3 && s.path[2] === "env");
  const others = secs.filter((s) => s !== main && s !== envSec);

  let block = main ? raw(st[main.h]) : `[mcp_servers.${tomlKey(name)}]${eol}`;
  const have = new Set<string>();
  if (main) {
    for (let i = main.h + 1; i < main.endTrim; i++) {
      const s = st[i];
      if (s.kind === "kv") {
        const k = s.key!;
        if (k[0] === "env") continue; // inline / dotted env moves into the [.env] sub-table below
        if (k.length === 1 && k[0] === "command") {
          block += `command = ${tomlString(want.command)}${eol}`;
          have.add("command");
          continue;
        }
        if (k.length === 1 && k[0] === "args") {
          block += `args = [${want.args.map(tomlString).join(", ")}]${eol}`;
          have.add("args");
          continue;
        }
        if (k.length === 1) have.add(k[0]);
      }
      block += raw(s);
    }
  }
  if (!have.has("command")) block += `command = ${tomlString(want.command)}${eol}`;
  if (!have.has("args")) block += `args = [${want.args.map(tomlString).join(", ")}]${eol}`;
  if (!have.has("startup_timeout_sec")) block += `startup_timeout_sec = ${want.startup_timeout_sec}${eol}`;
  if (!have.has("tool_timeout_sec")) block += `tool_timeout_sec = ${want.tool_timeout_sec}${eol}`;

  let envBody = "";
  const envKeys = new Set<string>();
  if (envSec) {
    for (let i = envSec.h + 1; i < envSec.endTrim; i++) {
      const s = st[i];
      if (s.kind === "kv" && s.key!.length === 1) {
        if (s.key![0] === PROFILE_KEY) continue;
        envKeys.add(s.key![0]);
      }
      envBody += raw(s);
    }
  }
  let added = 0;
  for (const [k, v] of Object.entries(want.env)) {
    if (envKeys.has(k)) continue;
    envBody += `${tomlKey(k)} = ${tomlString(v)}${eol}`;
    added++;
  }
  if (envKeys.size + added > 0) block += eol + (envSec ? raw(st[envSec.h]) : `[mcp_servers.${tomlKey(name)}.env]${eol}`) + envBody;
  for (const s of others) {
    block += eol;
    for (let i = s.h; i < s.endTrim; i++) block += raw(st[i]);
  }

  if (secs.length) {
    const gs = groups(st, secs);
    // replace the first group in place, remove the others (back to front so offsets stay valid)
    let out = text;
    for (const g of gs.slice(1).reverse()) {
      const c = cut(text, st, g[0].h, g[g.length - 1].endTrim);
      out = out.slice(0, c.start) + out.slice(c.end);
    }
    const g0 = gs[0];
    return out.slice(0, st[g0[0].h].start) + block + out.slice(st[g0[g0.length - 1].endTrim - 1].end);
  }
  // new table: after the last [mcp_servers.*] table, else at the end of the file — always preceded by one blank line
  const mcp = allSections(st).filter((s) => s.path[0] === "mcp_servers");
  if (mcp.length) {
    const last = mcp[mcp.length - 1];
    const pos = st[last.endTrim - 1].end;
    const lead = /\n$/.test(text.slice(0, pos)) ? "" : eol;
    return text.slice(0, pos) + lead + eol + block + text.slice(pos);
  }
  if (!text.trim()) return block;
  return (/\n$/.test(text) ? text : text + eol) + eol + block;
}

/** Remove [mcp_servers.<name>] and its sub-tables. Unchanged text when it is absent. */
export function removeServer(text: string, name: string): string {
  const st = scanToml(text);
  const bad = unsupportedForm(st, name);
  if (bad) throw new TomlError(bad);
  const secs = allSections(st).filter((s) => !st[s.h].array && isOurs(s.path, name));
  let out = text;
  for (const g of groups(st, secs).reverse()) {
    const c = cut(text, st, g[0].h, g[g.length - 1].endTrim);
    out = out.slice(0, c.start) + out.slice(c.end);
  }
  return out;
}
