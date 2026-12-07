// Pack loader — reads one pack folder (YAML modules) into a RawPack. No layering or cross-pack checks here.
import fs from "node:fs";
import path from "node:path";
import YAML, { LineCounter, isMap, isSeq } from "yaml";
import { oneLine } from "./text.js";
import type { ClassDef, Issue, ModuleInfo, PackMeta, PackNode, RawPack, RelItem, RelationDef, Source } from "./types.js";

export const YAML_FILE_RE = /\.ya?ml$/i;
/** Alias expansions allowed per file (anchors are rare in packs; this stops alias bombs). Engineering safeguard. */
const MAX_ALIAS_COUNT = 1000;
const NODE_KEYS = new Set(["id", "class", "label", "label_en", "aliases", "summary", "props", "source", "rel"]);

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

/** The folder that holds the YAML modules of a pack: the folder itself, or its src/ when the top level has none. */
export function findSrcDir(dir: string): string | null {
  if (yamlFilesIn(dir).length) return dir;
  const src = path.join(dir, "src");
  if (yamlFilesIn(src).length) return src;
  return null;
}

export interface SourceFile {
  name: string;
  text: string;
  /** Set when the file could not be read (error code such as EACCES, or "too-large"); text is then empty. */
  error?: string;
}

/** A module file larger than this is not read (a pack module is a few hundred kB at most). Engineering safeguard. */
export const MAX_MODULE_BYTES = 20 * 1024 * 1024;

/** Read the YAML modules of a folder. A file that cannot be read becomes an entry with `error` instead of throwing. */
/**
 * A parser message without the file's content: its first line only, quoted text (keys, values) replaced by an
 * ellipsis, control characters removed, clipped — an error must not carry what the file says.
 */
function parserMessage(msg: string): string {
  const first = msg.split("\n")[0].replace(/"[^"]*"/g, '"…"').replace(/'[^']*'/g, "'…'").replace(/:\s*$/, "");
  return oneLine(first).slice(0, 160);
}

export function readSourceFiles(srcDir: string): SourceFile[] {
  return yamlFilesIn(srcDir).map((name) => {
    const file = path.join(srcDir, name);
    try {
      if (fs.statSync(file).size > MAX_MODULE_BYTES) return { name, text: "", error: "too-large" };
      return { name, text: fs.readFileSync(file, "utf8") };
    } catch (err) {
      return { name, text: "", error: String((err as NodeJS.ErrnoException).code ?? "read-error") };
    }
  });
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

function relItems(raw: unknown, where: () => Issue, issues: Issue[]): RelItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push({ ...where(), level: "error", code: "bad_rel", message: "rel must be a list of [type, target] or {type, target, note} / rel 은 목록이어야 합니다" });
    return [];
  }
  const out: RelItem[] = [];
  raw.forEach((r, i) => {
    if (Array.isArray(r) && (r.length === 2 || r.length === 3) && typeof r[0] === "string" && typeof r[1] === "string") {
      out.push({ type: r[0].trim(), target: r[1].trim(), ...(r[2] !== undefined && r[2] !== null ? { note: String(r[2]) } : {}) });
    } else if (isObj(r) && typeof r.type === "string" && typeof r.target === "string") {
      out.push({ type: r.type.trim(), target: r.target.trim(), ...(r.note !== undefined && r.note !== null ? { note: String(r.note) } : {}) });
    } else {
      issues.push({
        ...where(),
        level: "error",
        code: "bad_rel",
        message: `rel[${i}] must be [type, target], [type, target, note] or {type, target, note}: ${JSON.stringify(r)} / 관계 형식 오류`,
      });
    }
  });
  return out;
}

/** Normalise one node mapping. Returns null when it cannot be used at all. */
export function normaliseNode(raw: unknown, ctx: { pack: string; file: string; module: string; line: number }, issues: Issue[]): PackNode | null {
  const base = { pack: ctx.pack, file: ctx.file, line: ctx.line };
  if (!isObj(raw)) {
    issues.push({ ...base, level: "error", code: "bad_node", message: `a node must be a mapping, got ${JSON.stringify(raw)} / 노드는 매핑이어야 합니다` });
    return null;
  }
  const id = str(raw.id)?.trim();
  if (!id) {
    issues.push({ ...base, level: "error", code: "missing_id", message: "node without id / id 가 없는 노드" });
    return null;
  }
  const where = (): Issue => ({ ...base, id, level: "error", code: "", message: "" });
  for (const k of Object.keys(raw)) {
    if (!NODE_KEYS.has(k)) issues.push({ ...base, id, level: "warning", code: "unknown_key", message: `unknown key '${k}' ignored / 알 수 없는 키 '${k}' 는 무시됩니다` });
  }
  let props: Record<string, unknown> | undefined;
  if (raw.props !== undefined && raw.props !== null) {
    if (isObj(raw.props)) props = raw.props;
    else issues.push({ ...base, id, level: "error", code: "bad_props", message: "props must be a mapping / props 는 매핑이어야 합니다" });
  }
  let source: Source | undefined;
  if (raw.source !== undefined && raw.source !== null) {
    if (isObj(raw.source)) source = raw.source as Source;
    else issues.push({ ...base, id, level: "error", code: "bad_source", message: "source must be a mapping {title, ref, url, retrieved, status} / source 는 매핑이어야 합니다" });
  }
  let aliases: string[] | undefined;
  if (Array.isArray(raw.aliases)) aliases = raw.aliases.map((a) => str(a)).filter((a): a is string => !!a);
  else if (typeof raw.aliases === "string") aliases = [raw.aliases];
  const rel = relItems(raw.rel, where, issues);
  const node: PackNode = { id, file: ctx.file, module: ctx.module, line: ctx.line };
  const cls = str(raw.class)?.trim();
  if (cls) node.class = cls;
  const label = str(raw.label);
  if (label !== undefined && label.trim()) node.label = label;
  const labelEn = str(raw.label_en);
  if (labelEn !== undefined && labelEn.trim()) node.label_en = labelEn;
  if (aliases?.length) node.aliases = aliases;
  const summary = str(raw.summary);
  if (summary !== undefined && summary.trim()) node.summary = summary;
  if (props) node.props = props;
  if (source) node.source = source;
  if (raw.rel !== undefined) node.rel = rel;
  return node;
}

function readVocabulary(data: Record<string, unknown>, file: string, pack: string, issues: Issue[]) {
  const classes: Record<string, ClassDef> = {};
  const relations: Record<string, RelationDef> = {};
  const sourceStatus: Record<string, string> = {};
  const base = { pack, file };
  if (data.classes !== undefined && data.classes !== null) {
    if (!isObj(data.classes)) issues.push({ ...base, level: "error", code: "vocab", message: "classes must be a mapping Name: {prefix, label, group} / classes 형식 오류" });
    else
      for (const [name, c] of Object.entries(data.classes)) {
        if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) {
          issues.push({ ...base, level: "error", code: "vocab", message: `class name '${name.slice(0, 60)}' must be UpperCamelCase ASCII — not added / 클래스 이름 형식 오류` });
          continue;
        }
        if (!isObj(c) || typeof c.prefix !== "string" || !/^[A-Z][A-Z0-9]*$/.test(c.prefix)) {
          issues.push({ ...base, level: "error", code: "vocab", message: `class ${name} needs prefix: <UPPERCASE> / 클래스 ${name} 에 prefix 가 필요합니다` });
          continue;
        }
        classes[name] = c as ClassDef;
      }
  }
  if (data.relations !== undefined && data.relations !== null) {
    if (!isObj(data.relations)) issues.push({ ...base, level: "error", code: "vocab", message: "relations must be a mapping name: {label, inverse} / relations 형식 오류" });
    else
      for (const [name, r] of Object.entries(data.relations)) {
        if (!/^[a-z][a-z0-9_]*$/.test(name)) {
          issues.push({ ...base, level: "error", code: "vocab", message: `relation name '${name.slice(0, 60)}' must be snake_case ASCII — not added / 관계 이름 형식 오류` });
          continue;
        }
        relations[name] = (isObj(r) ? r : {}) as RelationDef;
      }
  }
  if (data.source_status !== undefined && data.source_status !== null) {
    if (!isObj(data.source_status)) issues.push({ ...base, level: "error", code: "vocab", message: "source_status must be a mapping key: text / source_status 형식 오류" });
    else for (const [k, v] of Object.entries(data.source_status)) sourceStatus[k] = String(v ?? "");
  }
  const meta = isObj(data.meta) ? (data.meta as PackMeta) : {};
  const rawKinds = data.check_kinds ?? meta.check_kinds;
  const checkKinds = Array.isArray(rawKinds) ? rawKinds.map(String) : [];
  return { meta, classes, relations, sourceStatus, checkKinds };
}

/** Parse the files of one pack. `files` are in load order (name order). */
export function parsePack(id: string, dir: string, srcDir: string, builtin: boolean, files: SourceFile[]): RawPack {
  const issues: Issue[] = [];
  const pack: RawPack = {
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
    readIssues: issues,
  };
  for (const f of files) {
    if (f.error) {
      issues.push({
        pack: id,
        file: f.name,
        level: "error",
        code: "read",
        message:
          f.error === "too-large"
            ? `file is larger than ${MAX_MODULE_BYTES / 1024 / 1024} MB and was not read — split the module / 파일이 너무 커서 읽지 않았습니다`
            : `file could not be read (${f.error}) — check that it is not locked by another program or restricted by permissions / 파일을 읽을 수 없습니다`,
      });
      continue;
    }
    const lc = new LineCounter();
    let doc: YAML.Document.Parsed;
    let data: unknown;
    try {
      doc = YAML.parseDocument(f.text, { lineCounter: lc, prettyErrors: false });
      if (doc.errors.length) {
        for (const e of doc.errors) {
          const line = e.linePos?.[0]?.line ?? lc.linePos(e.pos[0]).line;
          issues.push({ pack: id, file: f.name, line, level: "error", code: "yaml", message: `YAML parse error: ${parserMessage(e.message)} / YAML 구문 오류 — fix the file` });
        }
        continue;
      }
      data = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT }) as unknown;
    } catch (err) {
      // e.g. too many alias expansions (a "billion laughs" file) or nesting too deep — the rest of the pack still loads
      issues.push({
        pack: id,
        file: f.name,
        level: "error",
        code: "yaml",
        message: `file could not be turned into data (${parserMessage(String((err as Error).message ?? err))}) — remove anchors/aliases or deep nesting / YAML 을 읽을 수 없습니다`,
      });
      continue;
    }
    if (data === null || data === undefined) {
      issues.push({ pack: id, file: f.name, level: "warning", code: "empty_file", message: "empty file skipped / 빈 파일은 건너뜁니다" });
      continue;
    }
    if (!isObj(data)) {
      issues.push({ pack: id, file: f.name, level: "error", code: "bad_file", message: "top level must be a mapping with `module` / 최상위는 module 을 가진 매핑이어야 합니다" });
      continue;
    }
    const isMeta = data.module === "meta" || (data.module === undefined && isObj(data.meta));
    if (isMeta) {
      if (pack.metaFile) {
        issues.push({ pack: id, file: f.name, level: "error", code: "meta", message: `second meta file (first: ${pack.metaFile}) — a pack has exactly one file with module: meta / meta 파일은 하나만` });
        continue;
      }
      pack.metaFile = f.name;
      const v = readVocabulary(data, f.name, id, issues);
      Object.assign(pack, { meta: v.meta, classes: v.classes, relations: v.relations, sourceStatus: v.sourceStatus, checkKinds: v.checkKinds });
      if (Array.isArray(data.nodes) && data.nodes.length)
        issues.push({ pack: id, file: f.name, level: "warning", code: "meta_nodes", message: "nodes in the meta file are ignored — put them in a module file / meta 파일의 nodes 는 무시됩니다" });
      continue;
    }
    let module = typeof data.module === "string" && data.module.trim() ? data.module.trim() : "";
    if (!module) {
      module = f.name.replace(YAML_FILE_RE, "").replace(/^\d+_/, "");
      issues.push({ pack: id, file: f.name, level: "warning", code: "no_module", message: `no 'module:' key — using '${module}' / module 키가 없어 파일 이름을 씁니다` });
    }
    for (const k of Object.keys(data)) {
      if (k !== "module" && k !== "nodes") issues.push({ pack: id, file: f.name, level: "warning", code: "unknown_key", message: `unknown top-level key '${k}' ignored / 알 수 없는 최상위 키` });
    }
    const info: ModuleInfo = { file: f.name, module, nodes: 0 };
    pack.modules.push(info);
    if (data.nodes === undefined || data.nodes === null) continue;
    if (!Array.isArray(data.nodes)) {
      issues.push({ pack: id, file: f.name, level: "error", code: "bad_file", message: "nodes must be a list / nodes 는 목록이어야 합니다" });
      continue;
    }
    const seq = doc.get("nodes", true);
    const lines: number[] = isSeq(seq) ? seq.items.map((it) => (isMap(it) && it.range ? lc.linePos(it.range[0]).line : 0)) : [];
    data.nodes.forEach((raw, i) => {
      const n = normaliseNode(raw, { pack: id, file: f.name, module, line: lines[i] ?? 0 }, issues);
      if (n) {
        pack.nodes.push(n);
        info.nodes++;
      }
    });
  }
  if (!pack.metaFile) {
    issues.push({
      pack: id,
      level: "error",
      code: "meta",
      message: "no meta file — add 00_meta.yaml with `module: meta` and `meta: {id, title}` (bulc_onto_create_pack writes one) / meta 파일이 없습니다",
    });
  } else if (pack.meta.id && pack.meta.id !== id) {
    issues.push({
      pack: id,
      file: pack.metaFile,
      level: "warning",
      code: "meta_id",
      message: `meta.id '${pack.meta.id}' differs from the folder name '${id}' — the folder name is the pack id / 폴더 이름이 팩 id 입니다`,
    });
  }
  return pack;
}

/** Read a pack folder from disk. Returns null when the folder holds no YAML (top level or src/). */
export function readPack(dir: string, builtin: boolean, id = path.basename(dir)): RawPack | null {
  const srcDir = findSrcDir(dir);
  if (!srcDir) return null;
  return parsePack(id, dir, srcDir, builtin, readSourceFiles(srcDir));
}
