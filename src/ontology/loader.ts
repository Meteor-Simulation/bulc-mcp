// Pack loader — reads one pack folder (YAML modules) into a RawPack. No layering or cross-pack checks here.
import fs from "node:fs";
import path from "node:path";
import YAML, { LineCounter, isMap, isSeq } from "yaml";
import { oneLine, quoted, stripInvisible } from "./text.js";
import type { ClassDef, Issue, ModuleInfo, PackMeta, PackNode, RawPack, RelItem, RelationDef, Source } from "./types.js";
import { IssueList, kindOf, type IssueCounts } from "./validate.js";

export const YAML_FILE_RE = /\.ya?ml$/i;
/** Alias expansions allowed per file (anchors are rare in packs; this stops alias bombs). Engineering safeguard. */
const MAX_ALIAS_COUNT = 1000;
const NODE_KEYS = new Set(["id", "class", "label", "label_en", "aliases", "summary", "props", "source", "rel"]);
/** `module: meta` at the top level of a file. */
export const META_MODULE_RE = /^module:\s*["']?meta["']?\s*(#.*)?$/m;

/** Class names (UpperCamelCase ASCII), id prefixes (capitals) and relation names (snake_case ASCII). */
const CLASS_NAME_RE = /^[A-Z][A-Za-z0-9]*$/;
const PREFIX_RE = /^[A-Z][A-Z0-9]*$/;
const RELATION_NAME_RE = /^[a-z][a-z0-9_]*$/;
/**
 * Source statuses and check kinds: one word of letters (any script), digits, '_', '.' or '-', at most 64 characters.
 * They are printed inside result lines, so they must not carry spaces, brackets or line breaks.
 */
export const VOCAB_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.-]{0,63}$/u;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function yamlFilesIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && YAML_FILE_RE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Whether one of the files is the pack's meta module (by name first, else by its `module: meta` line). */
function holdsMeta(dir: string, names: string[]): boolean {
  if (names.some((n) => /^(\d+_)?meta\.ya?ml$/i.test(n))) return true;
  return names.some((n) => {
    try {
      const st = fs.statSync(path.join(dir, n));
      return st.size <= 1024 * 1024 && META_MODULE_RE.test(fs.readFileSync(path.join(dir, n), "latin1"));
    } catch {
      return false;
    }
  });
}

/**
 * The folder that holds the YAML modules of a pack: the folder itself, or its src/ when the top level has none. When
 * both hold YAML files, the one with the meta module wins (a stray file next to src/ must not hide the pack).
 */
export function findSrcDir(dir: string): string | null {
  const top = yamlFilesIn(dir);
  const srcDir = path.join(dir, "src");
  const src = yamlFilesIn(srcDir);
  if (top.length && src.length) return !holdsMeta(dir, top) && holdsMeta(srcDir, src) ? srcDir : dir;
  if (top.length) return dir;
  if (src.length) return srcDir;
  return null;
}

export interface SourceFile {
  name: string;
  text: string;
  /**
   * Set when the file is not loaded: an error code such as EACCES, "too-large", "not-utf8", "utf16" or
   * "too-many-entries". Such a file is never rewritten.
   */
  error?: string;
  /** The file starts with a UTF-8 byte-order mark (kept when the file is written again). */
  bom?: boolean;
  /** Raw bytes of a file that is not UTF-8 (to tell whether it may hold a node id). */
  raw?: Buffer;
  /** Estimated entries of a file refused as too many. */
  entries?: number;
}

/** A module file larger than this is not read (a pack module is a few hundred kB at most). Engineering safeguard. */
export const MAX_MODULE_BYTES = 20 * 1024 * 1024;
/**
 * A module with more entries than this (counted as line breaks plus commas, an upper bound of its YAML items) is not
 * parsed. The YAML parser holds every item in memory: 1.2 million one-line entries took 17 s and 2.9 GB, 26,000
 * block-style nodes (310,000 line breaks and commas) 2 s and 0.45 GB. 300,000 keeps a module of 20,000+ ordinary nodes
 * readable and the worst case near 4 s / 0.7 GB; bigger packs split into several modules. Engineering safeguard.
 */
export const MAX_MODULE_ENTRIES = 300_000;

/** Line breaks plus commas: no YAML collection can have more items than this (+1). */
export function estimateEntries(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 44) n++;
  }
  return n;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Decode a module strictly as UTF-8 (a BOM is fine). UTF-16 and other encodings are refused, never guessed. */
export function decodeModule(buf: Buffer): { text: string; bom: boolean } | { error: "utf16" | "not-utf8" } {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return { error: "utf16" };
  // UTF-16 without a byte-order mark: every other byte of ASCII text is zero
  const head = buf.subarray(0, 4096);
  let zeros = 0;
  for (const b of head) if (b === 0) zeros++;
  if (head.length >= 4 && zeros * 4 >= head.length) return { error: "utf16" };
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  try {
    return { text: UTF8.decode(buf), bom }; // the decoder drops the BOM
  } catch {
    return { error: "not-utf8" };
  }
}

/** Read one module file; never throws (problems become `error`). */
export function readModuleFile(file: string, name = path.basename(file)): SourceFile {
  try {
    if (fs.statSync(file).size > MAX_MODULE_BYTES) return { name, text: "", error: "too-large" };
    const buf = fs.readFileSync(file);
    const d = decodeModule(buf);
    if ("error" in d) return { name, text: "", error: d.error, raw: buf };
    const entries = estimateEntries(d.text);
    if (entries > MAX_MODULE_ENTRIES) return { name, text: d.text, error: "too-many-entries", entries };
    return { name, text: d.text, ...(d.bom ? { bom: true } : {}) };
  } catch (err) {
    return { name, text: "", error: String((err as NodeJS.ErrnoException).code ?? "read-error") };
  }
}

/** Read the YAML modules of a folder. A file that cannot be read becomes an entry with `error` instead of throwing. */
export function readSourceFiles(srcDir: string): SourceFile[] {
  return yamlFilesIn(srcDir).map((name) => readModuleFile(path.join(srcDir, name), name));
}

/** Whether a file that is not loaded (unreadable, not UTF-8, too big) may hold the given id; unreadable files may. */
export function mayHoldId(f: SourceFile, id: string): boolean {
  if (f.text) return f.text.includes(id);
  if (f.raw) return f.raw.includes(Buffer.from(id, "utf8")) || f.raw.includes(Buffer.from(id, "utf16le")) || f.raw.includes(Buffer.from(id, "latin1"));
  return !!f.error;
}

/** Why a file is not loaded, for issues and refusals. */
export function fileErrorText(f: SourceFile): string {
  switch (f.error) {
    case "too-large":
      return `file is larger than ${MAX_MODULE_BYTES / 1024 / 1024} MB and was not read — split the module / 파일이 너무 커서 읽지 않았습니다`;
    case "utf16":
      return "file is UTF-16 encoded, not UTF-8 — it was not loaded and is never rewritten; save it as UTF-8 / UTF-16 파일입니다. UTF-8 로 저장하십시오";
    case "not-utf8":
      return "file is not UTF-8 (e.g. saved as ANSI / CP949) — it was not loaded and is never rewritten; save it as UTF-8 / UTF-8 파일이 아닙니다. UTF-8 로 저장하십시오";
    case "too-many-entries":
      return `file has about ${f.entries ?? "?"} entries (limit ${MAX_MODULE_ENTRIES}) and was not read — split the module into several files / 항목이 너무 많아 읽지 않았습니다`;
    default:
      return `file could not be read (${oneLine(f.error).slice(0, 40)}) — check that it is not locked by another program or restricted by permissions / 파일을 읽을 수 없습니다`;
  }
}

const fileErrorCode = (f: SourceFile): string =>
  f.error === "utf16" || f.error === "not-utf8" ? "encoding" : f.error === "too-many-entries" ? "too_many_entries" : "read";

/**
 * A parser message without the file's content: its first line only, quoted text (keys, values) replaced by an
 * ellipsis, control characters removed, clipped — an error must not carry what the file says.
 */
function parserMessage(msg: string): string {
  const first = msg.split("\n")[0].replace(/"[^"]*"/g, '"…"').replace(/'[^']*'/g, "'…'").replace(/:\s*$/, "");
  return oneLine(first).slice(0, 160);
}

/** Text of a scalar (numbers and booleans as written), without invisible characters; undefined for anything else. */
function scalarText(v: unknown): string | undefined {
  if (typeof v === "string") return stripInvisible(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

/** Every string inside a value without invisible characters (props and source of a node). */
function cleanDeep(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return stripInvisible(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > 64) return null; // deeper nesting (or an alias that contains itself) is cut off: the copy is never circular
  if (Array.isArray(v)) return v.map((x) => cleanDeep(x, depth + 1));
  const out: Record<string, unknown> = {};
  // defineProperty: a key named __proto__ stays an own key instead of replacing the copy's prototype
  for (const [k, x] of Object.entries(v)) Object.defineProperty(out, k, { value: cleanDeep(x, depth + 1), enumerable: true, writable: true, configurable: true });
  return out;
}

const SOURCE_TEXT_KEYS = ["title", "ref", "url", "retrieved", "status", "note"];

function relItems(raw: unknown, where: () => Issue, issues: IssueList): RelItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.add({ ...where(), level: "error", code: "bad_rel", message: "rel must be a list of [type, target] or {type, target, note} / rel 은 목록이어야 합니다" });
    return [];
  }
  const out: RelItem[] = [];
  raw.forEach((r, i) => {
    let type: unknown;
    let target: unknown;
    let note: unknown;
    if (Array.isArray(r) && (r.length === 2 || r.length === 3)) [type, target, note] = r;
    else if (isObj(r)) ({ type, target, note } = r);
    if (typeof type === "string" && typeof target === "string") {
      const n = note === undefined || note === null ? undefined : scalarText(note);
      if (note !== undefined && note !== null && n === undefined)
        issues.add({ ...where(), level: "warning", code: "bad_type", message: `rel[${i}] note must be text, not ${kindOf(note)} — ignored / 관계 메모는 문자열이어야 합니다` });
      out.push({ type: type.trim(), target: target.trim(), ...(n !== undefined ? { note: n } : {}) });
    } else {
      issues.add({
        ...where(),
        level: "error",
        code: "bad_rel",
        message: `rel[${i}] must be [type, target], [type, target, note] or {type, target, note} with text type and target / 관계 형식 오류`,
      });
    }
  });
  return out;
}

/** Normalise one node mapping. Returns null when it cannot be used at all. */
export function normaliseNode(raw: unknown, ctx: { pack: string; file: string; module: string; line: number }, issues: IssueList): PackNode | null {
  const base = { pack: ctx.pack, file: ctx.file, line: ctx.line };
  if (!isObj(raw)) {
    issues.add({ ...base, level: "error", code: "bad_node", message: `a node must be a mapping, not ${kindOf(raw)} / 노드는 매핑이어야 합니다` });
    return null;
  }
  if (raw.id !== undefined && raw.id !== null && scalarText(raw.id) === undefined) {
    issues.add({ ...base, level: "error", code: "bad_type", message: `id must be text, not ${kindOf(raw.id)} / id 는 문자열이어야 합니다` });
    return null;
  }
  const id = scalarText(raw.id)?.trim();
  if (!id) {
    issues.add({ ...base, level: "error", code: "missing_id", message: "node without id / id 가 없는 노드" });
    return null;
  }
  const where = (): Issue => ({ ...base, id, level: "error", code: "", message: "" });
  const badType = (key: string, v: unknown, level: "error" | "warning" = "error") =>
    issues.add({ ...base, id, level, code: "bad_type", message: `${key} must be text, not ${kindOf(v)} — ignored / ${key} 는 문자열이어야 합니다` });
  for (const k of Object.keys(raw)) {
    if (!NODE_KEYS.has(k)) issues.add({ ...base, id, level: "warning", code: "unknown_key", message: `unknown key ${quoted(k)} ignored / 알 수 없는 키는 무시됩니다` });
  }
  const text = (key: string): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === null) return undefined;
    const t = scalarText(v);
    if (t === undefined) badType(key, v);
    return t;
  };
  let props: Record<string, unknown> | undefined;
  if (raw.props !== undefined && raw.props !== null) {
    if (isObj(raw.props)) props = cleanDeep(raw.props) as Record<string, unknown>;
    else issues.add({ ...base, id, level: "error", code: "bad_props", message: "props must be a mapping / props 는 매핑이어야 합니다" });
  }
  let source: Source | undefined;
  if (raw.source !== undefined && raw.source !== null) {
    if (isObj(raw.source)) {
      source = cleanDeep(raw.source) as Source;
      for (const k of SOURCE_TEXT_KEYS) {
        const v = source[k];
        if (v === undefined || v === null) continue;
        const t = scalarText(v);
        if (t === undefined) {
          badType(`source.${k}`, v);
          delete source[k];
        } else source[k] = t;
      }
    } else issues.add({ ...base, id, level: "error", code: "bad_source", message: "source must be a mapping {title, ref, url, retrieved, status} / source 는 매핑이어야 합니다" });
  }
  let aliases: string[] | undefined;
  if (Array.isArray(raw.aliases)) {
    aliases = [];
    let bad = 0;
    for (const a of raw.aliases) {
      const t = scalarText(a);
      if (t === undefined) bad++;
      else if (t.trim()) aliases.push(t);
    }
    if (bad) issues.add({ ...base, id, level: "warning", code: "bad_type", message: `${bad} alias(es) are not text — ignored / 문자열이 아닌 별칭은 무시됩니다` });
  } else if (raw.aliases !== undefined && raw.aliases !== null) {
    const t = scalarText(raw.aliases);
    if (t === undefined) badType("aliases", raw.aliases, "warning");
    else if (t.trim()) aliases = [t];
  }
  const rel = relItems(raw.rel, where, issues);
  const node: PackNode = { id, file: ctx.file, module: ctx.module, line: ctx.line };
  const cls = text("class")?.trim();
  if (cls) node.class = cls;
  const label = text("label");
  if (label !== undefined && label.trim()) node.label = label;
  const labelEn = text("label_en");
  if (labelEn !== undefined && labelEn.trim()) node.label_en = labelEn;
  if (aliases?.length) node.aliases = aliases;
  const summary = text("summary");
  if (summary !== undefined && summary.trim()) node.summary = summary;
  if (props) node.props = props;
  if (source) node.source = source;
  if (raw.rel !== undefined) node.rel = rel;
  return node;
}

const META_TEXT_KEYS = ["id", "title", "title_en", "version", "namespace", "prefix", "description", "description_en", "created"];

function readMeta(raw: unknown, base: { pack: string; file: string }, issues: IssueList): PackMeta {
  if (raw === undefined || raw === null) return {};
  if (!isObj(raw)) {
    issues.add({ ...base, level: "error", code: "meta", message: `meta must be a mapping {id, title, …}, not ${kindOf(raw)} / meta 형식 오류` });
    return {};
  }
  const meta = cleanDeep(raw) as PackMeta;
  for (const k of META_TEXT_KEYS) {
    const v = meta[k];
    if (v === undefined || v === null) continue;
    const t = scalarText(v);
    if (t === undefined) {
      issues.add({ ...base, level: "error", code: "meta", message: `meta.${k} must be text, not ${kindOf(v)} — ignored / meta.${k} 는 문자열이어야 합니다` });
      delete meta[k];
    } else meta[k] = t;
  }
  if (meta.requires !== undefined && meta.requires !== null) {
    const r = meta.requires as unknown;
    const list = typeof r === "string" ? [r] : Array.isArray(r) ? r : null;
    if (!list) {
      issues.add({ ...base, level: "error", code: "meta", message: `meta.requires must be a list of pack ids, not ${kindOf(r)} — ignored / requires 는 팩 id 목록이어야 합니다` });
      delete meta.requires;
    } else {
      const ids = list.filter((x): x is string | number => typeof x === "string" || typeof x === "number").map((x) => String(x).trim()).filter(Boolean);
      if (ids.length !== list.length)
        issues.add({ ...base, level: "warning", code: "meta", message: "meta.requires entries that are not pack ids are ignored / requires 의 잘못된 항목은 무시됩니다" });
      meta.requires = ids;
    }
  }
  return meta;
}

/** Text fields of a class / relation definition: text or left out (with an issue). */
function cleanDef(name: string, def: Record<string, unknown>, keys: string[], what: string, base: { pack: string; file: string }, issues: IssueList): Record<string, unknown> {
  const out = cleanDeep(def) as Record<string, unknown>;
  for (const k of keys) {
    const v = out[k];
    if (v === undefined || v === null) continue;
    const t = scalarText(v);
    if (t === undefined) {
      issues.add({ ...base, level: "error", code: "vocab", message: `${what} ${name}: ${k} must be text, not ${kindOf(v)} — ignored / ${k} 는 문자열이어야 합니다` });
      delete out[k];
    } else out[k] = t;
  }
  return out;
}

function readVocabulary(data: Record<string, unknown>, file: string, pack: string, issues: IssueList) {
  const classes: Record<string, ClassDef> = {};
  const relations: Record<string, RelationDef> = {};
  const sourceStatus: Record<string, string> = {};
  const base = { pack, file };
  if (data.classes !== undefined && data.classes !== null) {
    if (!isObj(data.classes)) issues.add({ ...base, level: "error", code: "vocab", message: "classes must be a mapping Name: {prefix, label, group} / classes 형식 오류" });
    else
      for (const [name, c] of Object.entries(data.classes)) {
        if (!CLASS_NAME_RE.test(name)) {
          issues.add({ ...base, level: "error", code: "vocab", message: `class name ${quoted(name)} must be UpperCamelCase ASCII — not added / 클래스 이름 형식 오류` });
          continue;
        }
        if (!isObj(c) || typeof c.prefix !== "string" || !PREFIX_RE.test(c.prefix)) {
          issues.add({ ...base, level: "error", code: "vocab", message: `class ${name} needs prefix: <UPPERCASE> / 클래스 ${name} 에 prefix 가 필요합니다` });
          continue;
        }
        classes[name] = cleanDef(name, c, ["label", "label_en", "group"], "class", base, issues) as ClassDef;
      }
  }
  if (data.relations !== undefined && data.relations !== null) {
    if (!isObj(data.relations)) issues.add({ ...base, level: "error", code: "vocab", message: "relations must be a mapping name: {label, inverse} / relations 형식 오류" });
    else
      for (const [name, r] of Object.entries(data.relations)) {
        if (!RELATION_NAME_RE.test(name)) {
          issues.add({ ...base, level: "error", code: "vocab", message: `relation name ${quoted(name)} must be snake_case ASCII — not added / 관계 이름 형식 오류` });
          continue;
        }
        const def = cleanDef(name, isObj(r) ? r : {}, ["label", "label_en", "inverse"], "relation", base, issues);
        if (typeof def.inverse === "string" && !RELATION_NAME_RE.test(def.inverse)) {
          issues.add({ ...base, level: "warning", code: "vocab", message: `relation ${name}: inverse ${quoted(def.inverse)} must be snake_case ASCII — ignored / 역관계 이름 형식 오류` });
          delete def.inverse;
        }
        relations[name] = def as RelationDef;
      }
  }
  if (data.source_status !== undefined && data.source_status !== null) {
    if (!isObj(data.source_status)) issues.add({ ...base, level: "error", code: "vocab", message: "source_status must be a mapping key: text / source_status 형식 오류" });
    else
      for (const [k, v] of Object.entries(data.source_status)) {
        if (!VOCAB_NAME_RE.test(k)) {
          issues.add({
            ...base,
            level: "error",
            code: "vocab",
            message: `source status ${quoted(k)} must be one word (letters, digits, '_', '.', '-'; at most 64) — not added / 출처 상태 이름 형식 오류`,
          });
          continue;
        }
        const t = v === undefined || v === null ? "" : scalarText(v);
        if (t === undefined) {
          issues.add({ ...base, level: "error", code: "vocab", message: `source status ${k}: the text must be a string, not ${kindOf(v)} — not added / 출처 상태 설명은 문자열이어야 합니다` });
          continue;
        }
        sourceStatus[k] = t;
      }
  }
  const meta = readMeta(data.meta, base, issues);
  const rawKinds = data.check_kinds ?? meta.check_kinds;
  const checkKinds: string[] = [];
  if (rawKinds !== undefined && rawKinds !== null) {
    if (!Array.isArray(rawKinds)) issues.add({ ...base, level: "error", code: "vocab", message: `check_kinds must be a list of names, not ${kindOf(rawKinds)} / check_kinds 형식 오류` });
    else
      for (const k of rawKinds) {
        if (typeof k === "string" && VOCAB_NAME_RE.test(k)) checkKinds.push(k);
        else
          issues.add({
            ...base,
            level: "error",
            code: "vocab",
            message: `check kind ${typeof k === "string" ? quoted(k) : `(${kindOf(k)})`} must be one word (letters, digits, '_', '.', '-'; at most 64) — not added / 검사 종류 이름 형식 오류`,
          });
      }
  }
  if (meta.check_kinds !== undefined) meta.check_kinds = checkKinds;
  return { meta, classes, relations, sourceStatus, checkKinds };
}

/** A pack as read, with the counts of read issues that were not listed (see IssueList). */
export interface LoadedPack extends RawPack {
  readOverflow?: IssueCounts;
}

/**
 * Parse the files of one pack. `files` are in load order (name order). `keep` keeps issues past the list limit (the
 * nodes and files an edit touches).
 */
export function parsePack(id: string, dir: string, srcDir: string, builtin: boolean, files: SourceFile[], keep?: (i: Issue) => boolean): LoadedPack {
  const issues = new IssueList(keep);
  const pack: LoadedPack = {
    id,
    dir,
    srcDir,
    builtin,
    meta: {},
    metaFile: null,
    classes: {},
    relations: {},
    sourceStatus: {},
    checkKinds: [],
    modules: [],
    nodes: [],
    readIssues: issues.items,
  };
  for (const f of files) {
    try {
      parseFile(pack, f, issues);
    } catch (err) {
      // one broken file never stops the others
      issues.add({ pack: id, file: f.name, level: "error", code: "internal", message: `file could not be read into the pack (${oneLine((err as Error)?.message ?? err).slice(0, 120)}) / 파일을 처리할 수 없습니다` });
    }
  }
  if (!pack.metaFile) {
    issues.add({
      pack: id,
      level: "error",
      code: "meta",
      message: "no meta file — add 00_meta.yaml with `module: meta` and `meta: {id, title}` (bulc_onto_create_pack writes one) / meta 파일이 없습니다",
    });
  } else if (pack.meta.id && pack.meta.id !== id) {
    issues.add({
      pack: id,
      file: pack.metaFile,
      level: "warning",
      code: "meta_id",
      message: `meta.id ${quoted(pack.meta.id)} differs from the folder name '${id}' — the folder name is the pack id / 폴더 이름이 팩 id 입니다`,
    });
  }
  const c = issues.counts;
  if (c.unlisted) pack.readOverflow = unlistedCounts(issues);
  return pack;
}

/** Counts of the issues a list did not keep. */
function unlistedCounts(list: IssueList): IssueCounts {
  const codes = Object.create(null) as Record<string, number>;
  for (const [k, n] of Object.entries(list.counts.codes)) codes[k] = n;
  let errors = list.counts.errors;
  let warnings = list.counts.warnings;
  for (const i of list.items) {
    codes[i.code]--;
    if (i.level === "error") errors--;
    else warnings--;
  }
  for (const k of Object.keys(codes)) if (!codes[k]) delete codes[k];
  return { errors, warnings, codes, unlisted: list.counts.unlisted };
}

function parseFile(pack: LoadedPack, f: SourceFile, issues: IssueList): void {
  const id = pack.id;
  if (f.error) {
    issues.add({ pack: id, file: f.name, level: "error", code: fileErrorCode(f), message: fileErrorText(f) });
    return;
  }
  const entries = estimateEntries(f.text);
  if (entries > MAX_MODULE_ENTRIES) {
    issues.add({ pack: id, file: f.name, level: "error", code: "too_many_entries", message: fileErrorText({ ...f, error: "too-many-entries", entries }) });
    return;
  }
  const lc = new LineCounter();
  let doc: YAML.Document.Parsed;
  let data: unknown;
  try {
    doc = YAML.parseDocument(f.text, { lineCounter: lc, prettyErrors: false });
    if (doc.errors.length) {
      for (const e of doc.errors) {
        const line = e.linePos?.[0]?.line ?? lc.linePos(e.pos[0]).line;
        issues.add({ pack: id, file: f.name, line, level: "error", code: "yaml", message: `YAML parse error: ${parserMessage(e.message)} / YAML 구문 오류 — fix the file` });
      }
      return;
    }
    data = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT }) as unknown;
  } catch (err) {
    // e.g. too many alias expansions (a "billion laughs" file) or nesting too deep — the rest of the pack still loads
    issues.add({
      pack: id,
      file: f.name,
      level: "error",
      code: "yaml",
      message: `file could not be turned into data (${parserMessage(String((err as Error).message ?? err))}) — remove anchors/aliases or deep nesting / YAML 을 읽을 수 없습니다`,
    });
    return;
  }
  if (data === null || data === undefined) {
    issues.add({ pack: id, file: f.name, level: "warning", code: "empty_file", message: "empty file skipped / 빈 파일은 건너뜁니다" });
    return;
  }
  if (!isObj(data)) {
    issues.add({ pack: id, file: f.name, level: "error", code: "bad_file", message: "top level must be a mapping with `module` / 최상위는 module 을 가진 매핑이어야 합니다" });
    return;
  }
  const isMeta = data.module === "meta" || (data.module === undefined && isObj(data.meta));
  if (isMeta) {
    if (pack.metaFile) {
      issues.add({ pack: id, file: f.name, level: "error", code: "meta", message: `second meta file (first: ${pack.metaFile}) — a pack has exactly one file with module: meta / meta 파일은 하나만` });
      return;
    }
    pack.metaFile = f.name;
    const v = readVocabulary(data, f.name, id, issues);
    Object.assign(pack, { meta: v.meta, classes: v.classes, relations: v.relations, sourceStatus: v.sourceStatus, checkKinds: v.checkKinds });
    if (Array.isArray(data.nodes) && data.nodes.length)
      issues.add({ pack: id, file: f.name, level: "warning", code: "meta_nodes", message: "nodes in the meta file are ignored — put them in a module file / meta 파일의 nodes 는 무시됩니다" });
    return;
  }
  let module = typeof data.module === "string" && data.module.trim() ? data.module.trim() : "";
  if (!module) {
    module = f.name.replace(YAML_FILE_RE, "").replace(/^\d+_/, "");
    issues.add({ pack: id, file: f.name, level: "warning", code: "no_module", message: `no 'module:' key — using ${quoted(module)} / module 키가 없어 파일 이름을 씁니다` });
  }
  for (const k of Object.keys(data)) {
    if (k !== "module" && k !== "nodes") issues.add({ pack: id, file: f.name, level: "warning", code: "unknown_key", message: `unknown top-level key ${quoted(k)} ignored / 알 수 없는 최상위 키` });
  }
  const info: ModuleInfo = { file: f.name, module, nodes: 0 };
  pack.modules.push(info);
  if (data.nodes === undefined || data.nodes === null) return;
  if (!Array.isArray(data.nodes)) {
    issues.add({ pack: id, file: f.name, level: "error", code: "bad_file", message: "nodes must be a list / nodes 는 목록이어야 합니다" });
    return;
  }
  const seq = doc.get("nodes", true);
  const lines: number[] = isSeq(seq) ? seq.items.map((it) => (isMap(it) && it.range ? lc.linePos(it.range[0]).line : 0)) : [];
  data.nodes.forEach((raw, i) => {
    let n: PackNode | null = null;
    try {
      n = normaliseNode(raw, { pack: id, file: f.name, module, line: lines[i] ?? 0 }, issues);
    } catch (err) {
      issues.add({ pack: id, file: f.name, line: lines[i] ?? 0, level: "error", code: "internal", message: `node could not be read (${oneLine((err as Error)?.message ?? err).slice(0, 120)}) / 노드를 처리할 수 없습니다` });
    }
    if (n) {
      pack.nodes.push(n);
      info.nodes++;
    }
  });
}

/** Read a pack folder from disk. Returns null when the folder holds no YAML (top level or src/). */
export function readPack(dir: string, builtin: boolean, id = path.basename(dir)): RawPack | null {
  const srcDir = findSrcDir(dir);
  if (!srcDir) return null;
  const pack = parsePack(id, dir, srcDir, builtin, readSourceFiles(srcDir));
  // YAML files on the other level (next to src/, or in src/ beside a top-level pack) are not read: say so
  const other = srcDir === dir ? path.join(dir, "src") : dir;
  const stray = yamlFilesIn(other);
  if (stray.length)
    pack.readIssues.push({
      pack: id,
      level: "warning",
      code: "stray_yaml",
      message: `${stray.length} YAML file(s) in ${srcDir === dir ? "src/" : "the pack folder (next to src/)"} are not read — the pack's modules are in ${srcDir === dir ? "the pack folder" : "src/"}: ${stray
        .slice(0, 5)
        .map((n) => oneLine(n))
        .join(", ")}${stray.length > 5 ? " …" : ""} / 읽지 않는 YAML 파일이 있습니다`,
    });
  return pack;
}
