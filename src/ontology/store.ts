// OntologyStore — loads the built-in and user packs lazily, reloads when their files change, answers queries and writes
// user packs. Built-in packs are read-only; to change a built-in node, overlay it in a user pack.
import fs from "node:fs";
import path from "node:path";
import { BUILD_DIR } from "../paths.js";
import { writeDist, type DistPaths } from "./export.js";
import { Graph, type PackState } from "./graph.js";
import { checkLayout, type LayoutInput, type LayoutReport } from "./layout.js";
import { findSrcDir, parsePack, readPack, readSourceFiles, yamlFilesIn, YAML_FILE_RE, type SourceFile } from "./loader.js";
import { builtinPacksDir, isReservedFolder, userOntologyDir } from "./paths.js";
import { ID_RE, OntologyError, packIdProblem, type Issue, type NodeDef, type PackSummary, type RawPack, type RelItem, type Source } from "./types.js";
import { emptyVocabulary, has, type Refs } from "./validate.js";
import {
  addRelInFiles,
  metaFileText,
  moduleFileFor,
  moduleSlug,
  moduleText,
  removeNodeInFiles,
  removeRelInFiles,
  setMetaId,
  upsertInFiles,
  type MetaInput,
} from "./writer.js";
import type { OverlayInfo } from "./graph.js";

export interface OpenOptions {
  /** Folder that holds the built-in packs (default: <package root>/knowledge/packs). */
  builtinDir?: string;
  /** Folder that holds the user packs (default: BULC_MCP_ONTOLOGY_DIR, else <config dir>/BULC-MCP/ontology). */
  userDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Load only the built-in packs (lint). */
  builtinOnly?: boolean;
  /** Known tool names / BULC rule ids for the bulc_tools / bulc_rules warnings (default: read from the build folder). */
  refs?: { tools?: Iterable<string> | null; rules?: Iterable<string> | null };
}

export interface ImportOptions {
  id?: string;
  overwrite?: boolean;
}

export interface ImportResult {
  id: string;
  path: string;
  files: string[];
  nodes: number;
  replaced: boolean;
  /** Where the previous pack (or the replaced module file) was moved before it was replaced: <user dir>/_backup/<id>-<stamp>. */
  backup: string | null;
  /** Files of the previous pack that the imported pack does not have (they stay in the backup only). */
  only_in_previous: string[];
  /** Built-in or earlier nodes the imported pack overlays, with the rule props it changes. */
  overlaid: OverlaidNode[];
  /** First warnings of the imported pack (all of them are counted in warning_counts). */
  warnings: Issue[];
  warning_counts: Record<string, number>;
}

export interface OverlaidNode extends OverlayInfo {
  id: string;
}

export interface WriteResult {
  pack: string;
  file: string;
  path: string;
  created: boolean;
  warnings: Issue[];
  /** Set when the written node overlays a node of an earlier (e.g. built-in) pack. */
  overlay?: OverlayInfo;
}

export interface CaseInput {
  id?: string;
  label: string;
  label_en?: string;
  summary?: string;
  space?: string | string[];
  conditions?: string[];
  rules?: string[];
  layout?: unknown;
  supersedes?: string;
  status?: string;
}

export interface SimulationInput {
  id?: string;
  label: string;
  label_en?: string;
  summary?: string;
  tool?: string;
  inputs?: unknown;
  results?: unknown;
  assumptions?: unknown;
  project_file?: string;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
/** Local calendar date (YYYY-MM-DD), as the user reads it — not the UTC date. */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
/** Local time stamp for backup folder names: YYYYMMDD-HHMMSS. */
const stamp = () => {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
};

/** Block the thread briefly (lock and rename retries only). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Engineering safeguards for several MCP servers (one per AI client) writing to the same user folder.
/** Give up waiting for another writer of the same pack after this long (ms). */
const LOCK_WAIT_MS = 15_000;
/** A lock file older than this (ms) is left over from a crashed process and is taken over. */
const LOCK_STALE_MS = 60_000;
/** Pause between lock attempts (ms). */
const LOCK_RETRY_MS = 20;
/** Renames fail briefly on Windows while a virus scanner or indexer has the file open; retry this many times. */
const RENAME_TRIES = 25;

const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);
/** How long a lock file may answer with a transient Windows error (delete pending, scanner) before that error is reported (ms). */
const LOCK_BUSY_MS = 5_000;

/**
 * Delete a lock file. Windows may refuse for a moment while another process looks at it; a lock that still cannot be
 * deleted is left behind and taken over once it is older than LOCK_STALE_MS, so the result of the edit is never lost here.
 */
function removeLock(lock: string): void {
  try {
    fs.rmSync(lock, { force: true, maxRetries: 10, retryDelay: 20 });
  } catch {
    /* taken over later as a stale lock */
  }
}

/** fs.renameSync with retries on the transient Windows errors (EPERM / EBUSY while another process has the file open). */
function renameRetry(from: string, to: string): void {
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (i >= RENAME_TRIES || !TRANSIENT.has(String((err as NodeJS.ErrnoException).code))) throw err;
      sleepSync(10 * i);
    }
  }
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    renameRetry(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Every file under a folder, as paths relative to it (forward slashes). */
function filesUnder(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p, base));
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out.sort();
}

const isLink = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Tool names and BULC rule ids from the build folder; null when the file is absent (the check is skipped). */
function defaultRefs(): Refs {
  const snap = readJsonFile(path.join(BUILD_DIR, "tools-snapshot.json")) as { tools?: { name: string }[] } | null;
  const know = readJsonFile(path.join(BUILD_DIR, "knowledge.json")) as { rules?: { id: string }[] } | null;
  return {
    tools: snap?.tools ? new Set(snap.tools.map((t) => t.name)) : null,
    rules: know?.rules ? new Set(know.rules.map((r) => r.id)) : null,
  };
}

const SPACE_CLASS_LIST = ["SpaceType", "InstallCondition"] as const;
/** A single YAML module or exported JSON larger than this is not imported. Engineering safeguard. */
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

/** An optional text argument: strings are trimmed, numbers and booleans become strings, anything else is an error. */
function optText(o: Record<string, unknown>, name: string): string | undefined {
  const v = o[name.split(".").pop()!];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v !== "string") throw new OntologyError(`${name} must be a string / ${name} 는 문자열이어야 합니다`);
  return v.trim() || undefined;
}

/** A list of node ids / names: a list, or one string (also "A, B"). */
function idList(v: unknown, name: string): string[] {
  if (v === undefined || v === null || v === "") return [];
  if (typeof v === "string")
    return v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.map((x) => String(x).trim()).filter(Boolean);
  throw new OntologyError(`${name} must be a list of ids (or one id) / ${name} 는 id 목록이어야 합니다`);
}

const countBy = (items: Issue[]) => {
  const m: Record<string, number> = {};
  for (const i of items) m[i.code] = (m[i.code] ?? 0) + 1;
  return m;
};

export class OntologyStore {
  private cache: { sig: string; graph: Graph } | null = null;
  private refs: Refs | null = null;
  /** Pack locks this process holds (re-entrant count). */
  private held = new Map<string, number>();

  private constructor(
    readonly builtinDir: string,
    readonly userDir: string,
    readonly builtinOnly: boolean,
    refs: OpenOptions["refs"],
  ) {
    if (refs) this.setRefs(refs.tools ?? null, refs.rules ?? null);
  }

  static open(opts: OpenOptions = {}): OntologyStore {
    const env = opts.env ?? process.env;
    return new OntologyStore(
      path.resolve(opts.builtinDir ?? builtinPacksDir(env)),
      path.resolve(opts.userDir ?? userOntologyDir(env)),
      !!opts.builtinOnly,
      opts.refs,
    );
  }

  /** Tool names (bulc_tools) and BULC knowledge rule ids (bulc_rules) the validator accepts. */
  setRefs(tools: Iterable<string> | null, rules: Iterable<string> | null): void {
    this.refs = { tools: tools ? new Set(tools) : null, rules: rules ? new Set(rules) : null };
    this.cache = null;
  }

  private getRefs(): Refs {
    if (!this.refs) this.refs = defaultRefs();
    return this.refs;
  }

  /**
   * Run a read-modify-write of one user pack under a lock file (<user dir>/.lock-<id>), so several servers sharing the
   * folder (one per AI client) do not overwrite each other's edits. Re-entrant within this process.
   */
  private withLock<T>(id: string, fn: () => T): T {
    const n = this.held.get(id) ?? 0;
    if (n > 0) {
      this.held.set(id, n + 1);
      try {
        return fn();
      } finally {
        this.held.set(id, n);
      }
    }
    fs.mkdirSync(this.userDir, { recursive: true });
    const lock = path.join(this.userDir, `.lock-${id}`);
    const start = Date.now();
    let fd: number | null = null;
    while (fd === null) {
      try {
        fd = fs.openSync(lock, "wx");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (code !== "EEXIST") {
          // Windows answers EPERM / EBUSY / EACCES instead of EEXIST while another writer's lock file is being deleted
          // (delete pending) or a scanner holds it: wait briefly. A folder that really cannot be written still fails.
          if (!TRANSIENT.has(code) || Date.now() - start > LOCK_BUSY_MS) throw err;
          sleepSync(LOCK_RETRY_MS);
          continue;
        }
        let age = 0;
        try {
          age = Date.now() - fs.statSync(lock).mtimeMs;
        } catch {
          continue; // released in the meantime — try again at once
        }
        if (age > LOCK_STALE_MS) {
          removeLock(lock);
          continue;
        }
        if (Date.now() - start > LOCK_WAIT_MS)
          throw new OntologyError(`pack '${id}' is being written by another program (lock ${lock}) — try again in a moment / 다른 프로그램이 팩을 쓰는 중입니다`);
        sleepSync(LOCK_RETRY_MS);
      }
    }
    this.held.set(id, 1);
    try {
      fs.writeSync(fd, String(process.pid));
      // another writer may have changed the pack while we waited: graph() notices through the file signature (names,
      // sizes, modification times), and commit() compares the files on disk with what the edit started from
      return fn();
    } finally {
      this.held.delete(id);
      fs.closeSync(fd);
      removeLock(lock);
    }
  }

  // ── loading ─────────────────────────────────────────────────────────
  private packFolders(dir: string, user: boolean): string[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return []; // the folder does not exist (yet): no packs
    }
    const isDir = (e: fs.Dirent) => {
      if (e.isDirectory()) return true;
      if (!e.isSymbolicLink()) return false;
      try {
        return fs.statSync(path.join(dir, e.name)).isDirectory(); // a junction / symlink to a pack folder
      } catch {
        return false; // a broken link
      }
    };
    return entries
      .filter((e) => isDir(e) && !(user && isReservedFolder(e.name)))
      .map((e) => e.name)
      .sort()
      .map((n) => path.join(dir, n));
  }

  private folders(): { builtin: string[]; user: string[] } {
    return { builtin: this.packFolders(this.builtinDir, false), user: this.builtinOnly ? [] : this.packFolders(this.userDir, true) };
  }

  /** Cheap change signature: pack folders and the name, size and mtime of every YAML module. */
  signature(): string {
    const parts: string[] = [];
    const { builtin, user } = this.folders();
    for (const dir of [...builtin, ...user]) {
      const src = findSrcDir(dir);
      if (!src) continue;
      parts.push(src);
      for (const f of yamlFilesIn(src)) {
        try {
          const st = fs.statSync(path.join(src, f));
          parts.push(`${f}:${st.size}:${st.mtimeMs}`);
        } catch {
          parts.push(`${f}:gone`);
        }
      }
    }
    return parts.join("|");
  }

  /** Read every pack folder; a folder that cannot be read becomes a pack with one error, the others still load. */
  private rawPacks(): RawPack[] {
    const { builtin, user } = this.folders();
    const out: RawPack[] = [];
    for (const [dirs, isBuiltin] of [
      [builtin, true],
      [user, false],
    ] as const) {
      for (const d of dirs) {
        try {
          const p = readPack(d, isBuiltin);
          if (p) out.push(p);
        } catch (err) {
          const id = path.basename(d);
          out.push(
            parsePack(id, d, d, isBuiltin, [
              { name: "(folder)", text: "", error: String((err as NodeJS.ErrnoException).code ?? (err as Error).message ?? "read-error").slice(0, 80) },
            ]),
          );
        }
      }
    }
    return out;
  }

  /** The layered graph of every loaded pack (rebuilt when a pack file changed). */
  graph(): Graph {
    const sig = this.signature();
    if (this.cache && this.cache.sig === sig) return this.cache.graph;
    const graph = Graph.build(this.rawPacks(), this.getRefs());
    this.cache = { sig, graph };
    return graph;
  }

  invalidate(): void {
    this.cache = null;
  }

  // ── read API ────────────────────────────────────────────────────────
  summaries(): PackSummary[] {
    const g = this.graph();
    return g.packs.map((p) => this.summaryOf(g, p));
  }

  private summaryOf(g: Graph, p: PackState): PackSummary {
    const st = g.stats(p.raw.id);
    return {
      id: p.raw.id,
      title: String(p.raw.meta.title ?? p.raw.id),
      ...(p.raw.meta.title_en ? { title_en: String(p.raw.meta.title_en) } : {}),
      ...(p.raw.meta.version ? { version: String(p.raw.meta.version) } : {}),
      builtin: p.raw.builtin,
      path: p.raw.dir,
      nodes: st.nodes,
      edges: st.edges,
      classes: st.classes,
      source_status: st.source_status,
      errors: p.issues.filter((i) => i.level === "error").length,
      warnings: p.issues.filter((i) => i.level === "warning").length,
    };
  }

  packDetail(id: string) {
    const g = this.graph();
    const p = this.packState(g, id);
    const meta = p.raw.meta;
    return {
      ...this.summaryOf(g, p),
      meta,
      src: p.raw.srcDir,
      modules: p.raw.modules,
      meta_file: p.raw.metaFile,
      classes_declared: Object.keys(p.raw.classes),
      relations_declared: Object.keys(p.raw.relations),
      vocabulary: {
        classes: Object.fromEntries(Object.entries(p.vocab.classes).map(([k, c]) => [k, { prefix: c.prefix, label: c.label, label_en: c.label_en, group: c.group }])),
        relations: Object.fromEntries(Object.entries(p.vocab.relations).map(([k, r]) => [k, { label: r.label, label_en: r.label_en, inverse: r.inverse }])),
        source_status: p.vocab.sourceStatus,
        check_kinds: [...p.vocab.checkKinds],
      },
      issue_counts: countBy(p.issues),
      issues: p.issues,
      ...(p.raw.builtin ? {} : { dist: path.join(p.raw.dir, "dist") }),
    };
  }

  private packState(g: Graph, id: string): PackState {
    const p = g.pack(id);
    if (!p) {
      throw new OntologyError(
        `no pack '${id}' — loaded: ${g.packs.map((x) => x.raw.id).join(", ") || "(none)"}; create one with bulc_onto_create_pack / 팩이 없습니다`,
      );
    }
    return p;
  }

  private userPackState(g: Graph, id: string): PackState {
    const p = this.packState(g, id);
    if (p.raw.builtin)
      throw new OntologyError(
        `pack '${id}' is built in and read-only — create a user pack (bulc_onto_create_pack) and overlay the node there / 기본 팩은 읽기 전용입니다. 사용자 팩에서 덮어쓰십시오`,
      );
    return p;
  }

  search(query: string, opts: { cls?: string; pack?: string; status?: string; limit?: number } = {}) {
    const g = this.graph();
    if (opts.pack) this.packState(g, opts.pack);
    return g.search(query, opts);
  }

  describe(key: string) {
    return this.graph().describe(key);
  }

  neighbors(key: string, depth = 1, rels?: string[]) {
    const g = this.graph();
    for (const r of rels ?? []) if (!(r in g.vocab.relations)) throw new OntologyError(`unknown relation '${r}' — known: ${Object.keys(g.vocab.relations).join(", ")} / 알 수 없는 관계`);
    return g.neighbors(key, Math.min(3, Math.max(1, Math.floor(depth))), rels);
  }

  path(from: string, to: string) {
    return this.graph().path(from, to);
  }

  rulesFor(keys: string[]) {
    return this.graph().rulesFor(keys);
  }

  checkLayout(input: LayoutInput): LayoutReport {
    return checkLayout(this.graph(), input);
  }

  // ── writing ─────────────────────────────────────────────────────────
  /** Builds the graph with one pack's files replaced in memory, without touching the disk. */
  private candidate(g: Graph, raw: RawPack): Graph {
    // Graph.build orders the user packs (meta.requires, then id)
    return Graph.build([...g.packs.map((p) => p.raw).filter((p) => p.id !== raw.id), raw], this.getRefs());
  }

  private rawFromFiles(p: PackState, files: SourceFile[]): RawPack {
    return parsePack(p.raw.id, p.raw.dir, p.raw.srcDir, p.raw.builtin, files);
  }

  /**
   * Validate edited files; refuse on errors about the given ids or on file-level errors; else write the changed files.
   * Called under the pack lock; a file that changed on disk since `before` was read (an editor outside bulc-mcp) is not
   * overwritten. Returns the warnings about the given ids (overlay warnings included).
   */
  private commit(p: PackState, before: SourceFile[], after: SourceFile[], ids: string[]): Issue[] {
    const g = this.graph();
    const cand = this.candidate(g, this.rawFromFiles(p, after));
    const issues = cand.pack(p.raw.id)!.issues;
    const changed = after.filter((f) => before.find((b) => b.name === f.name)?.text !== f.text);
    const changedNames = new Set(changed.map((f) => f.name));
    const blocking = issues.filter((i) => i.level === "error" && ((i.id && ids.includes(i.id)) || (!i.id && i.file && changedNames.has(i.file))));
    if (blocking.length)
      throw new OntologyError(
        `not written — fix these first / 저장하지 않았습니다:\n${blocking.map((i) => `- [${i.code}] ${i.id ?? i.file ?? ""}: ${i.message}`).join("\n")}`,
        blocking,
      );
    for (const f of changed) {
      const target = path.join(p.raw.srcDir, f.name);
      const was = before.find((b) => b.name === f.name);
      let now: string | null = null;
      try {
        now = fs.readFileSync(target, "utf8");
      } catch {
        now = null; // the file does not exist (a new module)
      }
      if ((was ? was.text : null) !== now)
        throw new OntologyError(`${target} changed on disk while this edit was prepared (another program?) — nothing more was written; try again / 파일이 그사이 바뀌었습니다. 다시 시도하십시오`);
    }
    for (const f of changed) writeAtomic(path.join(p.raw.srcDir, f.name), f.text);
    this.invalidate();
    return issues.filter((i) => i.level === "warning" && i.id && ids.includes(i.id));
  }

  /** The pack id for a create or an import, or an error saying why it cannot be used. */
  private packId(raw: unknown): string {
    const id = String(raw ?? "").trim().toLowerCase();
    const problem = packIdProblem(id);
    if (problem) throw new OntologyError(`pack id '${String(raw ?? "").slice(0, 70)}' cannot be used: ${problem} — pass another id, e.g. my-company / 팩 id 를 쓸 수 없습니다`);
    return id;
  }

  createPack(input: MetaInput): { id: string; path: string; file: string } {
    if (typeof input?.id !== "string") throw new OntologyError("id must be a string, e.g. my-company / id 는 문자열이어야 합니다");
    const id = input.id.trim();
    if (id !== id.toLowerCase()) throw new OntologyError(`pack id '${id}' must be lower case, e.g. ${id.toLowerCase()} / 팩 id 는 소문자로`);
    this.packId(id);
    if (typeof input.title !== "string" || !input.title.trim()) throw new OntologyError("title is required / title 이 필요합니다");
    if (this.builtinOnly) throw new OntologyError("this store loads built-in packs only");
    return this.withLock(id, () => {
      const g = this.graph();
      if (g.pack(id)) throw new OntologyError(`pack '${id}' already exists (${g.pack(id)!.raw.dir}) — choose another id / 이미 있는 팩입니다`);
      const dir = path.join(this.userDir, id);
      if (fs.existsSync(dir) || isLink(dir)) throw new OntologyError(`folder ${dir} already exists — choose another id or remove the folder / 폴더가 이미 있습니다`);
      const requires = g.packs.filter((p) => p.raw.builtin).map((p) => p.raw.id);
      const text = metaFileText({ ...input, id, requires: input.requires ?? requires, namespace: input.namespace ?? `urn:bulc-mcp:ontology:${id}#` }, today());
      // validate the vocabulary against the loaded packs before writing
      const raw = parsePack(id, dir, dir, false, [{ name: "00_meta.yaml", text }]);
      const errors = this.candidate(g, raw).pack(id)!.issues.filter((i) => i.level === "error");
      if (errors.length) throw new OntologyError(`pack not created / 팩을 만들지 않았습니다:\n${errors.map((i) => `- ${i.message}`).join("\n")}`, errors);
      const file = path.join(dir, "00_meta.yaml");
      writeAtomic(file, text);
      this.invalidate();
      return { id, path: dir, file };
    });
  }

  /** A node argument as the tools pass it → NodeDef; wrong types are argument errors that name the field. */
  private normaliseInput(input: NodeDef | Record<string, unknown>): NodeDef {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new OntologyError("node must be an object {id, class, label, …} / node 는 객체여야 합니다");
    const node = input as Record<string, unknown>;
    const text = (k: string): string | undefined => {
      const v = node[k];
      if (v === undefined || v === null) return undefined;
      if (typeof v === "number" || typeof v === "boolean") return String(v);
      if (typeof v !== "string") throw new OntologyError(`node.${k} must be a string / node.${k} 는 문자열이어야 합니다`);
      return v.trim() || undefined;
    };
    const mapping = (k: string): Record<string, unknown> | undefined => {
      const v = node[k];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "object" || Array.isArray(v)) throw new OntologyError(`node.${k} must be an object (mapping) / node.${k} 는 객체여야 합니다`);
      return v as Record<string, unknown>;
    };
    const rel: RelItem[] = [];
    if (node.rel !== undefined && node.rel !== null) {
      if (!Array.isArray(node.rel)) throw new OntologyError("node.rel must be a list of [type, target] or {type, target, note} / rel 형식 오류");
      for (const r of node.rel as unknown[]) {
        if (Array.isArray(r) && r.length >= 2 && r.length <= 3 && r.every((x) => typeof x === "string")) rel.push({ type: r[0].trim(), target: r[1].trim(), ...(r[2] ? { note: r[2] } : {}) });
        else if (r && typeof r === "object" && !Array.isArray(r) && typeof (r as { type?: unknown }).type === "string" && typeof (r as { target?: unknown }).target === "string") {
          const o = r as { type: string; target: string; note?: unknown };
          rel.push({ type: o.type.trim(), target: o.target.trim(), ...(o.note !== undefined && o.note !== null && o.note !== "" ? { note: String(o.note) } : {}) });
        } else throw new OntologyError("each node.rel entry must be [type, target], [type, target, note] or {type, target, note} with strings / 관계 형식 오류");
      }
    }
    const id = text("id");
    const out: NodeDef = { id: id ?? "" };
    const cls = text("class");
    if (cls) out.class = cls;
    for (const k of ["label", "label_en", "summary"] as const) {
      const v = text(k);
      if (v) out[k] = v;
    }
    if (node.aliases !== undefined && node.aliases !== null) {
      if (typeof node.aliases === "string") out.aliases = [node.aliases.trim()].filter(Boolean);
      else if (Array.isArray(node.aliases)) out.aliases = node.aliases.map((a) => String(a).trim()).filter(Boolean);
      else throw new OntologyError("node.aliases must be a list of strings / aliases 는 문자열 목록이어야 합니다");
    }
    const props = mapping("props");
    if (props) out.props = props;
    const source = mapping("source");
    if (source) out.source = source as Source;
    if (rel.length) out.rel = rel;
    return out;
  }

  /** Refuse the meta module as a target: it holds the vocabulary and nodes there are ignored. */
  private checkModule(files: SourceFile[], metaFile: string | null, module: string | undefined): void {
    if (module === undefined) return;
    if (typeof module !== "string") throw new OntologyError("module must be a string, e.g. rules or 30_rules.yaml / module 은 문자열이어야 합니다");
    const t = moduleFileFor(files, module);
    if (t.module === "meta" || (metaFile !== null && t.name === metaFile))
      throw new OntologyError(`module '${module.slice(0, 60)}' is the pack's meta (vocabulary) file — nodes go to another module, e.g. added or rules / meta 파일에는 노드를 넣을 수 없습니다`);
  }

  /** Insert or update nodes of a user pack (one write; validated together). */
  upsertNodes(packId: string, nodes: NodeDef[], module?: string): { results: WriteResult[]; nodes: ReturnType<Graph["describe"]>[] } {
    if (!Array.isArray(nodes) || !nodes.length) throw new OntologyError("give at least one node / 노드가 필요합니다");
    this.userPackState(this.graph(), packId);
    return this.withLock(packId, () => {
      const g = this.graph();
      const p = this.userPackState(g, packId);
      const before = readSourceFiles(p.raw.srcDir);
      this.checkModule(before, p.raw.metaFile, module);
      let files = before;
      const written: { id: string; file: string; created: boolean }[] = [];
      for (const raw of nodes) {
        const n = this.normaliseInput(raw);
        if (!n.id) throw new OntologyError("node.id is required, e.g. RULE:MY-RULE / node.id 가 필요합니다");
        if (!ID_RE.test(n.id)) throw new OntologyError(`node.id '${n.id.slice(0, 60)}' must be <PREFIX>:<Name> in ASCII, e.g. RULE:MY-RULE / id 형식 오류`);
        const existing = g.nodes.get(n.id);
        const ownDef = p.raw.nodes.find((x) => x.id === n.id);
        const definedHere = !!ownDef || written.some((w) => w.id === n.id);
        if (!definedHere && !existing) {
          // a new node: draft unless the caller states the status
          n.source = { ...(n.source ?? {}), status: (n.source?.status as string | undefined) ?? "draft" };
          if (!n.class) {
            const cls = g.vocab.prefixClass.get(n.id.split(":")[0]);
            if (cls) n.class = cls;
          }
        } else if (!definedHere) {
          // an overlay: keep the class explicit so the definition stands on its own; its own source starts as draft
          if (!n.class && existing) n.class = existing.class;
          if (n.source && !n.source.status) n.source = { ...n.source, status: "draft" };
        } else if (n.source && !n.source.status && !ownDef?.source?.status) {
          // an update of this pack's own node: the source fields merge, the status stays unless given
          n.source = { ...n.source, status: "draft" };
        }
        const r = upsertInFiles(files, n, { module, packTitle: String(p.raw.meta.title ?? packId) });
        files = r.files;
        written.push({ id: n.id, file: r.file, created: r.created });
      }
      const warnings = this.commit(p, before, files, written.map((w) => w.id));
      const g2 = this.graph();
      const st2 = g2.pack(packId);
      return {
        results: written.map((w) => {
          const overlay = st2?.overlays.get(w.id);
          return {
            pack: packId,
            file: w.file,
            path: path.join(p.raw.srcDir, w.file),
            created: w.created,
            warnings: warnings.filter((i) => i.id === w.id),
            ...(overlay ? { overlay } : {}),
          };
        }),
        nodes: written.map((w) => g2.describe(w.id)),
      };
    });
  }

  upsertNode(packId: string, node: NodeDef, module?: string) {
    const r = this.upsertNodes(packId, [node], module);
    return { ...r.results[0], node: r.nodes[0] };
  }

  link(packId: string, fromKey: string, type: string, toKey: string, note?: string) {
    for (const [k, v] of [
      ["from", fromKey],
      ["type", type],
      ["to", toKey],
    ] as const)
      if (typeof v !== "string" || !v.trim()) throw new OntologyError(`${k} must be a non-empty string / ${k} 가 필요합니다`);
    this.userPackState(this.graph(), packId);
    return this.withLock(packId, () => {
      const g = this.graph();
      const p = this.userPackState(g, packId);
      if (!has(g.vocab.relations, type)) throw new OntologyError(`unknown relation '${type.slice(0, 60)}' — known: ${Object.keys(g.vocab.relations).join(", ")} / 알 수 없는 관계`);
      const from = g.resolve(fromKey);
      let to = toKey.trim();
      try {
        to = g.resolve(toKey);
      } catch {
        if (!ID_RE.test(to)) throw new OntologyError(`'${to.slice(0, 60)}' is neither a loaded node nor a node id <PREFIX>:<Name> / 대상이 노드가 아닙니다`);
      }
      const rel: RelItem = { type, target: to, ...(note ? { note: String(note) } : {}) };
      const before = readSourceFiles(p.raw.srcDir);
      const mine = p.raw.nodes.some((x) => x.id === from);
      const r = mine ? addRelInFiles(before, from, rel) : upsertInFiles(before, { id: from, class: g.nodes.get(from)!.class, rel: [rel] }, { packTitle: String(p.raw.meta.title ?? packId) });
      if (!r) return { pack: packId, from, type, to, added: false, overlay_stub: false, file: null, warnings: [] as Issue[] };
      const warnings = this.commit(p, before, r.files, [from]);
      return { pack: packId, from, type, to, added: true, overlay_stub: !mine, file: path.join(p.raw.srcDir, r.file), warnings };
    });
  }

  removeNode(packId: string, key: string) {
    if (typeof key !== "string" || !key.trim()) throw new OntologyError("id must be a non-empty string / id 가 필요합니다");
    this.userPackState(this.graph(), packId);
    return this.withLock(packId, () => {
      const g = this.graph();
      const p = this.userPackState(g, packId);
      const id = g.nodes.has(key) ? key : g.resolve(key);
      const before = readSourceFiles(p.raw.srcDir);
      const r = removeNodeInFiles(before, id);
      if (!r) throw new OntologyError(`${id} is not defined in pack '${packId}' (defined in: ${g.nodes.get(id)?.packs.join(", ") ?? "-"}) / 이 팩에 없는 노드입니다`);
      this.commit(p, before, r.files, []);
      const g2 = this.graph();
      const still = g2.nodes.get(id);
      const dangling = still ? [] : g2.edges.filter((e) => e.o === id).map((e) => ({ s: e.s, p: e.p, o: e.o, pack: e.pack }));
      return { pack: packId, id, file: path.join(p.raw.srcDir, r.file), removed: true, still_defined_by: still?.packs ?? [], dangling };
    });
  }

  removeRelation(packId: string, fromKey: string, type: string, toKey: string) {
    for (const [k, v] of [
      ["from", fromKey],
      ["type", type],
      ["to", toKey],
    ] as const)
      if (typeof v !== "string" || !v.trim()) throw new OntologyError(`${k} must be a non-empty string / ${k} 가 필요합니다`);
    this.userPackState(this.graph(), packId);
    return this.withLock(packId, () => {
      const g = this.graph();
      const p = this.userPackState(g, packId);
      const from = g.nodes.has(fromKey) ? fromKey : g.resolve(fromKey);
      let to = toKey.trim();
      if (!g.nodes.has(to)) {
        try {
          to = g.resolve(toKey);
        } catch {
          to = toKey.trim(); // a dangling target: match the id as written
        }
      }
      const before = readSourceFiles(p.raw.srcDir);
      const r = removeRelInFiles(before, from, type, to);
      if (!r || !r.removed) {
        const other = g.edges.find((e) => e.s === from && e.p === type && e.o === to);
        throw new OntologyError(
          other
            ? `${from} ${type} ${to} is stated by pack '${other.pack}'${g.pack(other.pack)?.raw.builtin ? " (built-in, read-only)" : ""}, not by '${packId}' / 다른 팩의 관계입니다`
            : `no relation ${from} ${type} ${to} in pack '${packId}' / 그런 관계가 없습니다`,
        );
      }
      this.commit(p, before, r.files, []);
      return { pack: packId, from, type, to, removed: r.removed, file: path.join(p.raw.srcDir, r.file) };
    });
  }

  recordCase(packId: string, input: { case: CaseInput; simulation?: SimulationInput; checks?: unknown; criterion?: unknown; overwrite?: boolean }) {
    this.userPackState(this.graph(), packId);
    return this.withLock(packId, () => this.recordCaseLocked(packId, input));
  }

  private recordCaseLocked(packId: string, input: { case: CaseInput; simulation?: SimulationInput; checks?: unknown; criterion?: unknown; overwrite?: boolean }) {
    const g = this.graph();
    this.userPackState(g, packId);
    if (!input || typeof input !== "object") throw new OntologyError("give {case, simulation?, checks?, criterion?} / 입력 형식 오류");
    const rawCase = input.case as unknown;
    if (!rawCase || typeof rawCase !== "object" || Array.isArray(rawCase)) throw new OntologyError("case must be an object {label, …} / case 는 객체여야 합니다");
    const cr = rawCase as Record<string, unknown>;
    const c = {
      id: optText(cr, "case.id"),
      label: optText(cr, "case.label"),
      label_en: optText(cr, "case.label_en"),
      summary: optText(cr, "case.summary"),
      space: idList(cr.space, "case.space"),
      conditions: idList(cr.conditions, "case.conditions"),
      rules: idList(cr.rules, "case.rules"),
      layout: cr.layout,
      supersedes: optText(cr, "case.supersedes"),
      status: optText(cr, "case.status"),
    };
    if (!c.label) throw new OntologyError("case.label is required / case.label 이 필요합니다");
    const overwrite = input.overwrite === true;
    const taken = new Set(g.nodes.keys());
    // additive unless overwrite: an explicit id that already exists is refused
    const claim = (what: string, id: string) => {
      if (!ID_RE.test(id)) throw new OntologyError(`${what} '${id.slice(0, 60)}' must be <PREFIX>:<Name> in ASCII / id 형식 오류`);
      if (g.nodes.has(id) && !overwrite)
        throw new OntologyError(`${id} already exists (${g.nodes.get(id)!.packs.join(" + ")}) — pass overwrite: true to update it, or leave the id out for a new one / 이미 있는 id 입니다`);
      taken.add(id);
      return id;
    };
    const slug = (s: string | undefined) => (s ?? "").normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    const freeId = (prefix: string, base: string) => {
      let id = `${prefix}:${base}`;
      for (let k = 2; taken.has(id); k++) id = `${prefix}:${base}-${k}`;
      taken.add(id);
      return id;
    };
    const caseId = c.id ? claim("case.id", c.id) : freeId("CASE", slug(c.label_en) || slug(c.label) || "Case");
    const local = caseId.split(":")[1] ?? "Case";
    const status = c.status ?? "draft";
    if (status !== "draft" && status !== "project-criterion") throw new OntologyError("case.status must be draft or project-criterion / 설계안 상태는 draft 또는 project-criterion");
    const rel: RelItem[] = [];
    for (const s of [...c.space, ...c.conditions]) rel.push({ type: "located_in", target: this.idOrRaw(g, s, [...SPACE_CLASS_LIST]) });
    const checks = compactChecks(input.checks);
    const ruleIds = new Set<string>([...c.rules.map((r) => this.idOrRaw(g, r, ["DesignRule"])), ...checks.map((x) => x.rule)]);
    for (const r of ruleIds) rel.push({ type: "derived_from", target: r });
    if (c.supersedes) rel.push({ type: "supersedes", target: this.idOrRaw(g, c.supersedes, ["DesignCase"]) });
    const nodes: NodeDef[] = [];
    let simId: string | undefined;
    const rawSim = input.simulation as unknown;
    if (rawSim !== undefined && rawSim !== null && (typeof rawSim !== "object" || Array.isArray(rawSim))) throw new OntologyError("simulation must be an object {label, …} / simulation 은 객체여야 합니다");
    const sr = rawSim as Record<string, unknown> | undefined;
    const sim = sr
      ? {
          id: optText(sr, "simulation.id"),
          label: optText(sr, "simulation.label"),
          label_en: optText(sr, "simulation.label_en"),
          summary: optText(sr, "simulation.summary"),
          tool: optText(sr, "simulation.tool"),
          project_file: optText(sr, "simulation.project_file"),
          inputs: sr.inputs,
          results: sr.results,
          assumptions: sr.assumptions,
        }
      : undefined;
    if (sim) {
      if (!sim.label) throw new OntologyError("simulation.label is required / simulation.label 이 필요합니다");
      const hasResults = sim.results !== undefined && sim.results !== null && !(typeof sim.results === "object" && !Object.keys(sim.results as object).length);
      const hasAssumptions = sim.assumptions !== undefined && sim.assumptions !== null && String(sim.assumptions).trim() !== "" && !(Array.isArray(sim.assumptions) && !sim.assumptions.length);
      if (hasResults && !hasAssumptions)
        throw new OntologyError("simulation.assumptions are required when results are given (fire size, ambient, mesh, head data, run time …) / 결과를 기록할 때는 가정 조건이 필요합니다");
      simId = sim.id ? claim("simulation.id", sim.id) : freeId("SIM", local);
      const props: Record<string, unknown> = {};
      for (const k of ["tool", "inputs", "results", "assumptions", "project_file"] as const) if (sim[k] !== undefined && sim[k] !== null) props[k] = sim[k];
      nodes.push({
        id: simId,
        class: "Simulation",
        label: sim.label,
        ...(sim.label_en ? { label_en: sim.label_en } : {}),
        ...(sim.summary ? { summary: sim.summary } : {}),
        props,
        source: { title: "BULC simulation", ...(sim.project_file ? { ref: sim.project_file } : {}), retrieved: today(), status: "simulation" },
        rel: [{ type: "produced_by", target: "PROD:BULC" }],
      });
      rel.push({ type: "evidenced_by", target: simId });
    }
    const crit = input.criterion;
    if (typeof crit === "string" && crit.trim()) {
      // an existing Criterion (id or exact name) is linked; any other text becomes a new Criterion node
      let critId: string | null = null;
      try {
        const found = g.resolve(crit, ["Criterion"]);
        critId = g.nodes.get(found)?.class === "Criterion" ? found : null;
      } catch {
        critId = null; // no Criterion of that name: a new one is created below
      }
      if (critId) rel.push({ type: "judged_by", target: critId });
      else {
        const id = freeId("CRIT", local);
        nodes.push({ id, class: "Criterion", label: crit.trim().slice(0, 80), summary: crit.trim(), props: { statement: crit.trim() }, source: { title: "project criterion", retrieved: today(), status: "project-criterion" } });
        rel.push({ type: "judged_by", target: id });
      }
    } else if (crit && typeof crit === "object" && !Array.isArray(crit)) {
      const o = crit as Record<string, unknown>;
      const label = optText(o, "criterion.label");
      if (!label) throw new OntologyError("criterion.label is required (or pass a CRIT id / text) / 판정 기준 label 이 필요합니다");
      const given = optText(o, "criterion.id");
      const id = given ? claim("criterion.id", given) : freeId("CRIT", local);
      const statement = optText(o, "criterion.statement");
      const summary = optText(o, "criterion.summary");
      if (o.props !== undefined && o.props !== null && (typeof o.props !== "object" || Array.isArray(o.props))) throw new OntologyError("criterion.props must be an object / props 는 객체여야 합니다");
      nodes.push({
        id,
        class: "Criterion",
        label,
        ...(summary ? { summary } : {}),
        props: { ...((o.props as Record<string, unknown> | undefined) ?? {}), ...(statement ? { statement } : {}) },
        source: { title: "project criterion", retrieved: today(), status: "project-criterion" },
      });
      rel.push({ type: "judged_by", target: id });
    } else if (crit !== undefined && crit !== null && crit !== "") throw new OntologyError("criterion must be a CRIT id, a text or {label, statement?} / criterion 형식 오류");
    const props: Record<string, unknown> = {};
    if (c.layout !== undefined) props.layout = c.layout;
    if (checks.length) {
      props.checks = checks;
      const verdict = (input.checks as { verdict?: unknown } | null)?.verdict;
      if (typeof verdict === "string") props.check_verdict = verdict;
    }
    nodes.unshift({
      id: caseId,
      class: "DesignCase",
      label: c.label,
      ...(c.label_en ? { label_en: c.label_en } : {}),
      ...(c.summary ? { summary: c.summary } : {}),
      ...(Object.keys(props).length ? { props } : {}),
      source: { title: "bulc_onto_record_case", retrieved: today(), status },
      rel,
    });
    const r = this.upsertNodes(packId, nodes, "cases");
    return { pack: packId, case: caseId, simulation: simId ?? null, written: r.results, nodes: r.nodes };
  }

  /** A loaded node (preferring the given classes when a name matches several), or a well-formed id not loaded yet. */
  private idOrRaw(g: Graph, key: string, prefer?: string[]): string {
    const k = key.trim();
    try {
      return g.resolve(k, prefer);
    } catch (err) {
      if (ID_RE.test(k)) return k; // a node id that is not defined yet (a dangling warning follows)
      throw err;
    }
  }

  build(packId: string, opts: { export?: boolean } = {}): { pack: string; ok: boolean; errors: Issue[]; warnings: Issue[]; warning_counts: Record<string, number>; paths: DistPaths | null } {
    const g = this.graph();
    const p = this.packState(g, packId);
    const errors = p.issues.filter((i) => i.level === "error");
    const warnings = p.issues.filter((i) => i.level === "warning");
    let paths: DistPaths | null = null;
    if (!errors.length && opts.export !== false) {
      const dir = p.raw.builtin ? path.join(this.userDir, "_dist", packId) : path.join(p.raw.dir, "dist");
      paths = writeDist(g, packId, dir);
    }
    return { pack: packId, ok: !errors.length, errors, warnings, warning_counts: countBy(warnings), paths };
  }

  // ── import ──────────────────────────────────────────────────────────
  /**
   * Import a pack folder (or its src/), a single YAML module, or an exported <id>.json into the user folder.
   * The pack is validated against the loaded packs first; nothing is written when it has errors or when the pack
   * exists and overwrite is not set.
   */
  importPack(src: string, opts: ImportOptions = {}): ImportResult {
    if (typeof src !== "string" || !src.trim()) throw new OntologyError("path is required: the absolute path of a pack folder, a .yaml module or an exported .json / 경로가 필요합니다");
    if (opts.id !== undefined && opts.id !== null && typeof opts.id !== "string") throw new OntologyError("id must be a string / id 는 문자열이어야 합니다");
    if (this.builtinOnly) throw new OntologyError("this store loads built-in packs only");
    const abs = path.resolve(src.trim());
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      throw new OntologyError(`${abs} does not exist — give the absolute path of a pack folder, a .yaml module or an exported .json / 경로가 없습니다`);
    }
    const source = this.readImportSource(abs, st, opts);
    return this.withLock(source.id, () => this.importLocked(source, opts));
  }

  /** Read what is to be imported (outside the lock). Refuses anything that is not an ontology pack, without quoting it. */
  private readImportSource(abs: string, st: fs.Stats, opts: ImportOptions): { id: string; files: SourceFile[]; module: string | null } {
    const g = this.graph();
    const notPack = (what: string) =>
      new OntologyError(`${abs} is not ${what} — nothing was imported. Give a pack folder (00_meta.yaml with module: meta), a module file (module: …, nodes: [...]) or an exported <id>.json / 온톨로지 팩이 아닙니다`);
    if (st.isDirectory()) {
      const srcDir = findSrcDir(abs);
      if (!srcDir) throw new OntologyError(`no .yaml files in ${abs} or ${path.join(abs, "src")} — nothing was imported / YAML 파일이 없습니다`);
      let files = readSourceFiles(srcDir);
      const unreadable = files.filter((f) => f.error);
      if (unreadable.length) throw new OntologyError(`cannot read ${unreadable.map((f) => `${f.name} (${f.error})`).join(", ")} in ${srcDir} — nothing was imported / 읽을 수 없는 파일이 있습니다`);
      const probe = parsePack("probe", abs, srcDir, false, files);
      if (!probe.metaFile && !probe.nodes.length) throw notPack("an ontology pack (no meta file and no nodes)");
      const folder = path.basename(abs).toLowerCase() === "src" ? path.basename(path.dirname(abs)) : path.basename(abs);
      const id = this.packId(opts.id ?? (probe.meta.id !== undefined ? String(probe.meta.id) : folder));
      if (probe.metaFile) {
        const mf = files.find((f) => f.name === probe.metaFile)!;
        if (probe.meta.id !== id) files = files.map((f) => (f === mf ? setMetaId(mf, id) : f));
      } else files = [{ name: "00_meta.yaml", text: metaFileText({ id, title: id, requires: this.builtinIds(g) }, today()) }, ...files];
      return { id, files, module: null };
    }
    if (st.size > MAX_IMPORT_BYTES) throw new OntologyError(`${abs} is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB — nothing was imported / 파일이 너무 큽니다`);
    if (YAML_FILE_RE.test(abs)) {
      const text = fs.readFileSync(abs, "utf8");
      const probe = parsePack("probe", path.dirname(abs), path.dirname(abs), false, [{ name: path.basename(abs), text }]);
      if (probe.metaFile) throw new OntologyError(`${abs} is the meta (vocabulary) file of a pack — import the whole pack folder instead / 팩 폴더 전체를 가져오십시오`);
      if (probe.readIssues.some((i) => i.code === "yaml" || i.code === "bad_file") || !probe.modules.length) throw notPack("a pack module (YAML with module: and nodes:)");
      if (!/^nodes\s*:/m.test(text)) throw notPack("a pack module (it has no nodes: list)");
      const id = this.packId(opts.id ?? moduleSlug(path.basename(abs)).replace(/_/g, "-"));
      return { id, files: [{ name: path.basename(abs), text }], module: path.basename(abs) };
    }
    if (/\.json$/i.test(abs)) {
      let data: Record<string, unknown> | null = null;
      try {
        data = JSON.parse(fs.readFileSync(abs, "utf8")) as Record<string, unknown>;
      } catch {
        throw notPack("valid JSON");
      }
      if (!data || typeof data !== "object" || !Array.isArray(data.nodes)) throw notPack("a pack export {meta, classes, relations, nodes, edges}");
      const meta = (data.meta && typeof data.meta === "object" ? data.meta : {}) as Record<string, unknown>;
      const id = this.packId(opts.id ?? (typeof meta.id === "string" ? meta.id : path.basename(abs, path.extname(abs))));
      return { id, files: this.filesFromExport(g, id, data), module: null };
    }
    throw new OntologyError(`${abs}: give a pack folder, a .yaml module or an exported .json / 지원하지 않는 형식입니다`);
  }

  /** Validate and write an import under the pack lock. A replaced pack (or module file) is moved to _backup first. */
  private importLocked(source: { id: string; files: SourceFile[]; module: string | null }, opts: ImportOptions): ImportResult {
    const { id, module } = source;
    const g = this.graph();
    const existing = g.pack(id);
    if (existing?.raw.builtin) throw new OntologyError(`'${id}' is the id of a built-in pack — import under another id (id: …) / 기본 팩 id 와 같습니다`);
    const dir = path.join(this.userDir, id);
    const exists = fs.existsSync(dir) || isLink(dir);
    if (exists && isLink(dir) && (opts.overwrite || !module))
      throw new OntologyError(
        `${dir} is a link (junction) to another folder — it is not replaced; update the pack at the link target, or remove the link and import again / 링크 폴더는 바꾸지 않습니다`,
      );
    let files = source.files;
    let targetSrc = dir;
    if (module) {
      targetSrc = existing ? existing.raw.srcDir : dir;
      const current = existing ? readSourceFiles(existing.raw.srcDir) : [{ name: "00_meta.yaml", text: metaFileText({ id, title: id, requires: this.builtinIds(g) }, today()) }];
      if (current.some((f) => f.name === module) && !opts.overwrite)
        throw new OntologyError(`pack '${id}' already has ${module} — pass overwrite: true to replace it (the old file is kept in _backup) / 같은 파일이 있습니다`);
      files = [...current.filter((f) => f.name !== module), ...source.files].sort((a, b) => (a.name < b.name ? -1 : 1));
    } else if (exists && !opts.overwrite)
      throw new OntologyError(`pack '${id}' already exists in ${dir} — pass overwrite: true to replace it (the old folder is moved to _backup) / 이미 있는 팩입니다`);
    const raw = parsePack(id, dir, targetSrc, false, files);
    const cand = this.candidate(g, raw).pack(id)!;
    const errors = cand.issues.filter((i) => i.level === "error");
    if (errors.length)
      throw new OntologyError(
        `pack '${id}' has ${errors.length} error(s) — nothing was imported / 오류가 있어 가져오지 않았습니다:\n${errors
          .slice(0, 30)
          .map((i) => `- [${i.code}] ${i.file ?? ""}${i.line ? `:${i.line}` : ""} ${i.id ?? ""}: ${i.message}`)
          .join("\n")}${errors.length > 30 ? `\n… +${errors.length - 30}` : ""}`,
        errors,
      );
    let backup: string | null = null;
    let onlyInPrevious: string[] = [];
    if (module) {
      const target = path.join(targetSrc, module);
      if (fs.existsSync(target)) {
        backup = this.backupDir(id);
        fs.mkdirSync(backup, { recursive: true });
        fs.copyFileSync(target, path.join(backup, module));
      }
      for (const f of files) if (f.name === module || !fs.existsSync(path.join(targetSrc, f.name))) writeAtomic(path.join(targetSrc, f.name), f.text);
    } else {
      fs.mkdirSync(this.userDir, { recursive: true });
      const tmp = path.join(this.userDir, `.import-${id}-${process.pid}`);
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      for (const f of files) fs.writeFileSync(path.join(tmp, f.name), f.text, "utf8");
      if (exists) {
        const names = new Set(files.map((f) => f.name));
        onlyInPrevious = filesUnder(dir).filter((f) => !names.has(f));
        backup = this.backupDir(id);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        renameRetry(dir, backup);
        try {
          renameRetry(tmp, dir);
        } catch (err) {
          let restored = true;
          try {
            renameRetry(backup, dir);
          } catch {
            restored = false;
          }
          fs.rmSync(tmp, { recursive: true, force: true });
          const code = String((err as NodeJS.ErrnoException).code ?? (err as Error).message);
          throw new OntologyError(
            restored
              ? `could not replace ${dir} (${code}) — the previous pack was restored; close programs that use the folder and try again / 교체하지 못해 이전 팩을 되돌렸습니다`
              : `could not replace ${dir} (${code}) and could not move the previous pack back — it is in ${backup}; move it back by hand / 이전 팩은 ${backup} 에 있습니다`,
          );
        }
      } else renameRetry(tmp, dir);
    }
    this.invalidate();
    const warnings = cand.issues.filter((i) => i.level === "warning");
    return {
      id,
      path: dir,
      files: files.map((f) => f.name),
      nodes: cand.nodeIds.length,
      replaced: exists && !module,
      backup,
      only_in_previous: onlyInPrevious.slice(0, 200),
      overlaid: [...cand.overlays].slice(0, 200).map(([nid, o]) => ({ id: nid, ...o })),
      warnings: warnings.slice(0, 50),
      warning_counts: countBy(warnings),
    };
  }

  /** A fresh backup folder <user dir>/_backup/<id>-<YYYYMMDD-HHMMSS>[-n] (reserved name: never loaded as a pack). */
  private backupDir(id: string): string {
    const base = path.join(this.userDir, "_backup", `${id}-${stamp()}`);
    let dir = base;
    for (let k = 2; fs.existsSync(dir); k++) dir = `${base}-${k}`;
    return dir;
  }

  private builtinIds(g: Graph): string[] {
    return g.packs.filter((p) => p.raw.builtin).map((p) => p.raw.id);
  }

  /** YAML files for a pack rebuilt from an exported <id>.json. */
  private filesFromExport(g: Graph, id: string, data: Record<string, unknown>): SourceFile[] {
    const meta = (data.meta && typeof data.meta === "object" ? data.meta : {}) as Record<string, unknown>;
    const ownVocab = (data.own_vocabulary && typeof data.own_vocabulary === "object" ? data.own_vocabulary : null) as Record<string, unknown> | null;
    // newer exports name the pack's own vocabulary; older ones list everything it saw — keep what the built-in packs lack
    const base = ownVocab ? emptyVocabulary() : ([...g.packs].reverse().find((p) => p.raw.builtin)?.vocab ?? emptyVocabulary());
    const pick = (o: unknown, known: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(o && typeof o === "object" ? (o as Record<string, unknown>) : {}).filter(([k]) => !has(known, k)));
    const vocabSource = ownVocab ?? data;
    const checkKinds = ownVocab && Array.isArray(ownVocab.check_kinds) ? ownVocab.check_kinds.map(String) : [];
    const metaIn: MetaInput = {
      ...(checkKinds.length ? { check_kinds: checkKinds } : {}),
      id,
      title: typeof meta.title === "string" ? meta.title : id,
      ...(typeof meta.title_en === "string" ? { title_en: meta.title_en } : {}),
      ...(typeof meta.description === "string" ? { description: meta.description } : {}),
      ...(typeof meta.namespace === "string" ? { namespace: meta.namespace } : {}),
      ...(typeof meta.prefix === "string" ? { prefix: meta.prefix } : {}),
      ...(typeof meta.version === "string" ? { version: meta.version } : {}),
      requires: Array.isArray(meta.requires) ? meta.requires.map(String) : this.builtinIds(g),
      classes: pick(vocabSource.classes, base.classes),
      relations: pick(vocabSource.relations, base.relations),
      source_status: pick(vocabSource.source_status, base.sourceStatus) as Record<string, string>,
    };
    const relOf = new Map<string, RelItem[]>();
    for (const e of Array.isArray(data.edges) ? (data.edges as Record<string, unknown>[]) : []) {
      if (typeof e?.s !== "string" || typeof e.p !== "string" || typeof e.o !== "string") continue;
      if (!relOf.has(e.s)) relOf.set(e.s, []);
      relOf.get(e.s)!.push({ type: e.p, target: e.o, ...(typeof e.note === "string" ? { note: e.note } : {}) });
    }
    const byModule = new Map<string, NodeDef[]>();
    for (const n of data.nodes as Record<string, unknown>[]) {
      if (!n || typeof n.id !== "string") continue;
      const module = moduleSlug(typeof n.module === "string" ? n.module : "imported");
      if (n.own && typeof n.own === "object" && !Array.isArray(n.own)) {
        // the pack's own definition: an overlay stub comes back as the stub it was
        const o = n.own as Record<string, unknown>;
        const node = this.normaliseInput({ ...o, id: n.id });
        if (!byModule.has(module)) byModule.set(module, []);
        byModule.get(module)!.push(node);
        continue;
      }
      const node: NodeDef = {
        id: n.id,
        ...(typeof n.class === "string" ? { class: n.class } : {}),
        ...(typeof n.label === "string" ? { label: n.label } : {}),
        ...(typeof n.label_en === "string" ? { label_en: n.label_en } : {}),
        ...(Array.isArray(n.aliases) ? { aliases: n.aliases.map(String) } : {}),
        ...(typeof n.summary === "string" ? { summary: n.summary } : {}),
        ...(n.props && typeof n.props === "object" ? { props: n.props as Record<string, unknown> } : {}),
        ...(n.source && typeof n.source === "object" ? { source: n.source as Source } : {}),
        ...(relOf.has(n.id) ? { rel: relOf.get(n.id) } : {}),
      };
      if (!byModule.has(module)) byModule.set(module, []);
      byModule.get(module)!.push(node);
    }
    const files: SourceFile[] = [{ name: "00_meta.yaml", text: metaFileText(metaIn, today()) }];
    let k = 10;
    for (const [module, nodes] of byModule) {
      const name = `${String(k).padStart(2, "0")}_${module}.yaml`;
      files.push({ name, text: moduleText(name, module, nodes, `imported from ${id}.json (bulc-mcp)`) });
      k = Math.min(k + 1, 99);
    }
    return files;
  }
}

/** Compact a bulc_onto_check_layout result (or a list of results) for storage in a design case. */
export function compactChecks(checks: unknown): { rule: string; check: string | null; verdict: string; measured?: unknown; limit?: unknown; unit?: string }[] {
  const list = Array.isArray(checks) ? checks : checks && typeof checks === "object" && Array.isArray((checks as { results?: unknown }).results) ? (checks as { results: unknown[] }).results : [];
  const out: { rule: string; check: string | null; verdict: string; measured?: unknown; limit?: unknown; unit?: string }[] = [];
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.rule !== "string" || !ID_RE.test(o.rule) || typeof o.verdict !== "string") continue;
    out.push({
      rule: o.rule,
      check: typeof o.check === "string" ? o.check : null,
      verdict: o.verdict,
      ...(o.measured !== undefined && o.measured !== null ? { measured: o.measured } : {}),
      ...(o.limit !== undefined && o.limit !== null ? { limit: o.limit } : {}),
      ...(typeof o.unit === "string" ? { unit: o.unit } : {}),
    });
  }
  return out;
}
