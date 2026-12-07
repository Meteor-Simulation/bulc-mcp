// OntologyStore — loads the built-in and user packs lazily, reloads when their files change, answers queries and writes
// user packs. Built-in packs are read-only; to change a built-in node, overlay it in a user pack.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { BUILD_DIR } from "../paths.js";
import { writeDist, type DistPaths } from "./export.js";
import { AmbiguousNameError, Graph, type PackState } from "./graph.js";
import { checkLayout, type LayoutInput, type LayoutReport } from "./layout.js";
import {
  decodeModule,
  fileErrorText,
  findSrcDir,
  parsePack,
  readModuleFile,
  readPack,
  readSourceFiles,
  yamlFilesIn,
  YAML_FILE_RE,
  type SourceFile,
} from "./loader.js";
import { builtinPacksDir, isReservedFolder, userOntologyDir } from "./paths.js";
import { asText, clipLine, nameText, oneLine, quoted } from "./text.js";
import { ID_RE, OntologyError, packIdProblem, type Issue, type NodeDef, type PackSummary, type RawPack, type RelItem, type Source } from "./types.js";
import { emptyVocabulary, has, type IssueCounts, type Refs } from "./validate.js";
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
/**
 * A lock file older than this (ms) whose holder cannot be checked (another computer sharing the folder, or no holder
 * written) is left over from a crashed process and is taken over.
 */
const LOCK_STALE_MS = 60_000;
/**
 * A lock whose holder still runs on this computer is taken over only after this long (ms): a process id can be reused
 * by another program, but a live writer is never pushed out after a minute. A dead holder is taken over at once.
 */
const LOCK_STALE_LIVE_MS = 10 * 60_000;
/** Pause between lock attempts (ms). */
const LOCK_RETRY_MS = 20;
/** Renames fail briefly on Windows while a virus scanner or indexer has the file open; retry this many times. */
const RENAME_TRIES = 25;

/** Windows answers these while a file is being deleted (delete pending) or a scanner holds it; they pass. */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

const HOST = os.hostname();
/** Lock tokens this process holds (any store): a lock of this process id with another token is a leftover. */
const HELD_TOKENS = new Set<string>();

/** Whether a process of this computer is running (a process we may not signal is running). */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockInfo {
  /** The file's text as read (compared before a takeover). */
  raw: string;
  pid: number | null;
  host: string | null;
  token: string | null;
  /** Age of the lock file (ms). */
  age: number;
}

/** Read a lock file; null when it is gone. Old servers wrote the process id only. */
function readLock(file: string): LockInfo | null {
  let raw: string;
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { raw: "", pid: null, host: null, token: null, age: 0 }; // cannot be read right now: treat as held
  }
  const info: LockInfo = { raw, pid: null, host: null, token: null, age: Date.now() - mtime };
  // the process id alone (old servers) is valid JSON too, a number: read it before the object form
  if (/^\d+$/.test(raw.trim())) {
    info.pid = Number(raw.trim());
    return info;
  }
  try {
    const j = JSON.parse(raw) as { pid?: unknown; host?: unknown; token?: unknown } | null;
    if (j && typeof j === "object") {
      if (typeof j.pid === "number") info.pid = j.pid;
      if (typeof j.host === "string") info.host = j.host;
      if (typeof j.token === "string") info.token = j.token;
    }
  } catch {
    /* not a lock this server wrote: its age decides */
  }
  return info;
}

/** A lock left by a holder that is gone (or, when the holder cannot be checked, an old one). */
function lockIsStale(info: LockInfo): boolean {
  const local = info.pid !== null && (info.host === null || info.host === HOST);
  if (!local) return info.age > LOCK_STALE_MS;
  if (info.pid === process.pid) return !(info.token && HELD_TOKENS.has(info.token)) && (info.token !== null || info.age > LOCK_STALE_MS);
  return !pidAlive(info.pid!) || info.age > LOCK_STALE_LIVE_MS;
}

/** A takeover guard (see takeOverLock) is held for a moment; one this old was left by a process that stopped. */
const LOCK_GUARD_STALE_MS = 10_000;

/**
 * Remove a stale lock, exclusively. Only the writer that holds the takeover guard (<lock>.takeover, created exclusively)
 * may remove it, and only after reading it again under the guard: while the stale lock exists nobody else can create
 * the lock, so what is removed is exactly the lock judged stale — never a lock another writer has just taken. Returns
 * whether the lock was removed; otherwise the caller waits and tries again.
 */
function takeOverLock(lock: string, stale: LockInfo): boolean {
  const guard = `${lock}.takeover`;
  let fd: number;
  try {
    fd = fs.openSync(guard, "wx");
  } catch {
    // another writer is taking the lock over; a guard whose process is gone (this process holds none between calls), or
    // an old one, is cleared for the next try
    const g = readLock(guard);
    const gone = !!g && g.pid !== null && (g.host === null || g.host === HOST) && (g.pid === process.pid || !pidAlive(g.pid));
    if (g && (gone || g.age > LOCK_GUARD_STALE_MS)) removeFile(guard);
    return false;
  }
  try {
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: HOST }));
    } finally {
      fs.closeSync(fd);
    }
    const now = readLock(lock);
    if (!now || now.raw !== stale.raw || !lockIsStale(now)) return !now; // released, or taken by a live writer meanwhile
    try {
      fs.rmSync(lock, { force: true, maxRetries: 10, retryDelay: 20 });
      return true;
    } catch {
      return false; // cannot be deleted right now: the wait goes on
    }
  } finally {
    removeFile(guard);
  }
}

/**
 * Delete a file (lock, temp file). Windows may refuse for a moment while another process looks at it; a lock that
 * still cannot be deleted is left behind and taken over as a stale lock, so the result of the edit is never lost here.
 */
function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 20 });
  } catch {
    /* taken over later as a stale lock */
  }
}

/** Temp files (<file>.<pid>.tmp) of writers that are gone: they are never loaded, and removed here. */
function removeDeadLeftovers(dir: string, re: RegExp): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = re.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && !pidAlive(pid)) removeFile(path.join(dir, name));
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

/** The bytes of a module as it is written: UTF-8, with the byte-order mark it had. */
const fileText = (f: SourceFile): string => (f.bom ? String.fromCharCode(0xfeff) : "") + f.text;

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

/** Remove .import-<id>-<pid> folders of processes that are gone (an import that stopped before the pack was replaced). */
function removeDeadImports(userDir: string, id: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(userDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(`.import-${id}-`)) continue;
    const pid = Number(name.slice(`.import-${id}-`.length));
    if (Number.isInteger(pid) && pid !== process.pid && !pidAlive(pid)) fs.rmSync(path.join(userDir, name), { recursive: true, force: true });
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
/** Longest pack title that create_pack accepts (characters): a title is a name, not a text. */
const MAX_TITLE_CHARS = 200;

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
  /** Pack locks this store holds (re-entrant count). */
  private held = new Map<string, number>();
  /** Lock file and token of each pack lock this store holds. */
  private tokens = new Map<string, { lock: string; token: string }>();
  /** Problems of the user folder itself (folders that are not loaded, interrupted imports), from the last scan. */
  private folderIssues: Issue[] = [];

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
   * Run a read-modify-write of one user pack under a lock file (<user dir>/.lock-<id>, holding this process's id, the
   * computer name and a token), so several servers sharing the folder (one per AI client) do not overwrite each other's
   * edits. Re-entrant within this store. A lock whose process is gone is taken over at once, an old one of another
   * computer after LOCK_STALE_MS; the takeover is exclusive, and every write first checks that the lock is still ours.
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
    const token = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    const content = JSON.stringify({ pid: process.pid, host: HOST, token });
    const start = Date.now();
    for (;;) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(lock, "wx");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (code === "EEXIST") {
          const info = readLock(lock);
          if (!info) continue; // released in the meantime — try again at once
          if (lockIsStale(info) && takeOverLock(lock, info)) continue; // removed: try again at once
        } else if (!TRANSIENT.has(code)) throw err;
        // held by another writer, or Windows answers EPERM / EBUSY / EACCES while a lock file is being deleted (delete
        // pending) or a scanner holds it: wait, for the whole wait — a folder that really cannot be written fails after it
        if (Date.now() - start > LOCK_WAIT_MS) {
          if (code !== "EEXIST")
            throw new OntologyError(
              `the lock file of pack ${quoted(id)} could not be created for ${LOCK_WAIT_MS / 1000} s (${code}) — another program (sync client, antivirus) may hold it, or the folder cannot be written / 잠금 파일을 만들 수 없습니다`,
            );
          throw new OntologyError(`pack ${quoted(id)} is being written by another program (lock ${lock}) — try again in a moment / 다른 프로그램이 팩을 쓰는 중입니다`);
        }
        sleepSync(LOCK_RETRY_MS);
        continue;
      }
      try {
        fs.writeSync(fd, content);
      } catch (err) {
        fs.closeSync(fd);
        removeFile(lock);
        throw err;
      }
      fs.closeSync(fd);
      break;
    }
    this.held.set(id, 1);
    this.tokens.set(id, { lock, token });
    HELD_TOKENS.add(token);
    try {
      // another writer may have changed the pack while we waited: graph() notices through the file signature (names,
      // sizes, modification times), and commit() compares the files on disk with what the edit started from
      return fn();
    } finally {
      this.held.delete(id);
      this.tokens.delete(id);
      HELD_TOKENS.delete(token);
      // remove the lock only while it is still ours (a takeover gave it to another writer)
      if (readLock(lock)?.token === token) removeFile(lock);
    }
  }

  /**
   * Before anything is written under a pack lock: the lock must still be ours. A writer stalled so long that another one
   * took the lock over stops here instead of overwriting that writer's edit. Refreshes the lock's time.
   */
  private assertLock(id: string): void {
    const t = this.tokens.get(id);
    if (!t) return;
    const info = readLock(t.lock);
    if (info?.token !== t.token)
      throw new OntologyError(
        `pack ${quoted(id)} was taken over by another program while this edit was prepared (its lock is no longer this server's) — nothing was written; try again / 다른 프로그램이 잠금을 가져가 저장하지 않았습니다. 다시 시도하십시오`,
      );
    const now = new Date();
    try {
      fs.utimesSync(t.lock, now, now);
    } catch {
      /* the time only delays a takeover */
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

  /**
   * The user folders that are loaded as packs. A folder whose name is not a valid pack id, or is the id of a built-in
   * pack, is not loaded (create and import refuse such ids too): it is reported in the pack list instead. So are imports
   * that were interrupted (a .import-<id>-<pid> folder of a process that is gone).
   */
  private userFolders(builtin: string[]): string[] {
    const issues: Issue[] = [];
    const builtinIds = new Set(builtin.map((d) => path.basename(d).toLowerCase()));
    const out: string[] = [];
    for (const d of this.packFolders(this.userDir, true)) {
      const name = path.basename(d);
      const problem = builtinIds.has(name.toLowerCase())
        ? "is the id of a built-in pack — a user pack cannot take its place; rename the folder (e.g. my-copy) to load it as a user pack that overlays the built-in one"
        : packIdProblem(name);
      if (!problem) {
        out.push(d);
        continue;
      }
      issues.push({
        level: "error",
        code: "pack_folder",
        file: d,
        message: `folder ${quoted(name, 70)} is not loaded: the name ${problem} / 이 폴더는 팩으로 읽지 않습니다`,
      });
    }
    try {
      for (const e of fs.readdirSync(this.userDir, { withFileTypes: true })) {
        const m = /^\.import-(.+)-(\d+)$/.exec(e.name);
        if (!m || !e.isDirectory() || pidAlive(Number(m[2]))) continue;
        const target = path.join(this.userDir, m[1]);
        const missing = !fs.existsSync(target);
        issues.push({
          level: missing ? "error" : "warning",
          code: "interrupted_import",
          file: path.join(this.userDir, e.name),
          message: missing
            ? `an import of pack ${quoted(m[1], 70)} was interrupted: the new files are in ${e.name} and the previous pack in ${path.join("_backup", `${m[1]}-…`)} — rename one of them to ${m[1]} (or import again) / 가져오기가 중단되었습니다. 이전 팩은 _backup 에 있습니다`
            : `leftover of an interrupted import of pack ${quoted(m[1], 70)} (the pack was not changed) — it is removed by the next import of that pack, or delete it / 중단된 가져오기의 임시 폴더입니다`,
        });
      }
    } catch {
      /* no user folder yet */
    }
    this.folderIssues = issues.map((i) => ({ ...i, message: oneLine(i.message), ...(i.file ? { file: oneLine(i.file) } : {}) }));
    return out;
  }

  private folders(): { builtin: string[]; user: string[] } {
    const builtin = this.packFolders(this.builtinDir, false);
    return { builtin, user: this.builtinOnly ? [] : this.userFolders(builtin) };
  }

  /** Problems of the user folder itself: folders that are not loaded as packs, interrupted imports. */
  listIssues(): Issue[] {
    this.graph();
    return [...this.folderIssues];
  }

  /** Cheap change signature: pack folders and the name, size and mtime of every YAML module. */
  signature(): string {
    const parts: string[] = [];
    const { builtin, user } = this.folders();
    parts.push(`issues:${this.folderIssues.length}`);
    for (const dir of [...builtin, ...user]) {
      const src = findSrcDir(dir);
      if (!src) continue;
      parts.push(src);
      // YAML on the other level is not loaded but reported (stray_yaml): its names belong to the signature too
      parts.push(`other:${yamlFilesIn(src === dir ? path.join(dir, "src") : dir).join(",")}`);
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
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    return {
      id: p.raw.id,
      title: text(p.raw.meta.title) ?? p.raw.id,
      ...(text(p.raw.meta.title_en) ? { title_en: text(p.raw.meta.title_en) } : {}),
      ...(text(p.raw.meta.version) ? { version: text(p.raw.meta.version) } : {}),
      builtin: p.raw.builtin,
      path: p.raw.dir,
      nodes: st.nodes,
      edges: st.edges,
      classes: st.classes,
      source_status: st.source_status,
      errors: p.counts.errors,
      warnings: p.counts.warnings,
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
      issue_counts: { ...p.counts.codes },
      issues: p.issues,
      ...(p.counts.unlisted ? { issues_unlisted: p.counts.unlisted } : {}),
      ...(p.raw.builtin ? {} : { dist: path.join(p.raw.dir, "dist") }),
    };
  }

  private packState(g: Graph, id: string): PackState {
    const p = typeof id === "string" ? g.pack(id) : undefined;
    if (!p) {
      throw new OntologyError(
        `no pack ${quoted(id, 70)} — loaded: ${g.packs.map((x) => x.raw.id).join(", ") || "(none)"}; create one with bulc_onto_create_pack / 팩이 없습니다`,
      );
    }
    return p;
  }

  /** A user pack to write into: not built in, and with its meta file (without it the pack is not loaded as a whole). */
  private userPackState(g: Graph, id: string): PackState {
    const p = this.packState(g, id);
    if (p.raw.builtin)
      throw new OntologyError(
        `pack ${quoted(id)} is built in and read-only — create a user pack (bulc_onto_create_pack) and overlay the node there / 기본 팩은 읽기 전용입니다. 사용자 팩에서 덮어쓰십시오`,
      );
    if (!p.raw.metaFile)
      throw new OntologyError(
        `pack ${quoted(id)} has no meta file in ${p.raw.srcDir} — nothing was written; fix the pack first (bulc_onto_packs pack: ${quoted(id)} lists its problems) / meta 파일이 없어 저장하지 않았습니다`,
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
    for (const r of rels ?? []) if (!has(g.vocab.relations, r)) throw new OntologyError(`unknown relation ${quoted(r)} — known: ${Object.keys(g.vocab.relations).join(", ")} / 알 수 없는 관계`);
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
  private candidate(g: Graph, raw: RawPack, focus?: { ids: string[]; files: string[] }): Graph {
    // Graph.build orders the user packs (meta.requires, then id)
    return Graph.build([...g.packs.map((p) => p.raw).filter((p) => p.id !== raw.id), raw], this.getRefs(), {
      ...(focus ? { focus: { pack: raw.id, ids: new Set(focus.ids), files: new Set(focus.files) } } : {}),
    });
  }

  private rawFromFiles(p: PackState, files: SourceFile[], keep?: (i: Issue) => boolean): RawPack {
    return parsePack(p.raw.id, p.raw.dir, p.raw.srcDir, p.raw.builtin, files, keep);
  }

  /**
   * Validate edited files; refuse on errors about the given ids or on file-level errors; else write the changed files.
   * Called under the pack lock; a file that changed on disk since `before` was read (an editor outside bulc-mcp) is not
   * overwritten, and nothing is written once the lock is no longer ours. Returns the warnings about the given ids
   * (overlay warnings included).
   */
  private commit(p: PackState, before: SourceFile[], after: SourceFile[], ids: string[]): Issue[] {
    const g = this.graph();
    const beforeByName = new Map(before.map((b) => [b.name, b]));
    const changed = after.filter((f) => beforeByName.get(f.name)?.text !== f.text);
    const changedNames = new Set(changed.map((f) => f.name));
    const keep = (i: Issue) => (i.id ? ids.includes(i.id) : !!i.file && changedNames.has(i.file));
    const cand = this.candidate(g, this.rawFromFiles(p, after, keep), { ids, files: [...changedNames] });
    const issues = cand.pack(p.raw.id)!.issues;
    const blocking = issues.filter((i) => i.level === "error" && ((i.id && ids.includes(i.id)) || (!i.id && i.file && changedNames.has(i.file))));
    if (blocking.length)
      throw new OntologyError(
        `not written — fix these first / 저장하지 않았습니다:\n${blocking.map((i) => `- [${i.code}] ${i.id ?? i.file ?? ""}: ${i.message}`).join("\n")}`,
        blocking,
      );
    for (const f of changed) {
      const target = path.join(p.raw.srcDir, f.name);
      const was = beforeByName.get(f.name);
      // read back exactly as the loader reads (strict UTF-8): a file saved meanwhile in another encoding is a change too
      const now = fs.existsSync(target) ? readModuleFile(target, f.name) : null;
      const same = was ? !!now && !now.error && !was.error && now.text === was.text : now === null;
      if (!same)
        throw new OntologyError(`${target} changed on disk while this edit was prepared (another program?) — nothing more was written; try again / 파일이 그사이 바뀌었습니다. 다시 시도하십시오`);
    }
    this.assertLock(p.raw.id);
    removeDeadLeftovers(p.raw.srcDir, /\.(\d+)\.tmp$/);
    for (const f of changed) writeAtomic(path.join(p.raw.srcDir, f.name), fileText(f));
    this.invalidate();
    return issues.filter((i) => i.level === "warning" && i.id && ids.includes(i.id));
  }

  /** The pack id for a create or an import, or an error saying why it cannot be used. */
  private packId(raw: unknown): string {
    const id = asText(raw).trim().toLowerCase();
    const problem = packIdProblem(id);
    if (problem) throw new OntologyError(`pack id ${quoted(raw ?? "", 70)} cannot be used: ${problem} — pass another id, e.g. my-company / 팩 id 를 쓸 수 없습니다`);
    return id;
  }

  createPack(input: MetaInput): { id: string; path: string; file: string } {
    if (typeof input?.id !== "string") throw new OntologyError("id must be a string, e.g. my-company / id 는 문자열이어야 합니다");
    const id = input.id.trim();
    if (id !== id.toLowerCase()) throw new OntologyError(`pack id ${quoted(id, 70)} must be lower case, e.g. ${clipLine(id.toLowerCase(), 70)} / 팩 id 는 소문자로`);
    this.packId(id);
    if (typeof input.title !== "string" || !input.title.trim()) throw new OntologyError("title is required / title 이 필요합니다");
    if (input.title.trim().length > MAX_TITLE_CHARS)
      throw new OntologyError(`title is too long (${input.title.trim().length} characters, at most ${MAX_TITLE_CHARS}) / title 이 너무 깁니다(최대 ${MAX_TITLE_CHARS}자)`);
    if (this.builtinOnly) throw new OntologyError("this store loads built-in packs only");
    return this.withLock(id, () => {
      const g = this.graph();
      if (g.pack(id)) throw new OntologyError(`pack ${quoted(id)} already exists (${g.pack(id)!.raw.dir}) — choose another id / 이미 있는 팩입니다`);
      const dir = path.join(this.userDir, id);
      if (fs.existsSync(dir) || isLink(dir)) throw new OntologyError(`folder ${dir} already exists — choose another id or remove the folder / 폴더가 이미 있습니다`);
      const requires = g.packs.filter((p) => p.raw.builtin).map((p) => p.raw.id);
      const text = metaFileText({ ...input, id, requires: input.requires ?? requires, namespace: input.namespace ?? `urn:bulc-mcp:ontology:${id}#` }, today());
      // validate the vocabulary against the loaded packs before writing
      const raw = parsePack(id, dir, dir, false, [{ name: "00_meta.yaml", text }]);
      const errors = this.candidate(g, raw).pack(id)!.issues.filter((i) => i.level === "error");
      if (errors.length) throw new OntologyError(`pack not created / 팩을 만들지 않았습니다:\n${errors.map((i) => `- ${i.message}`).join("\n")}`, errors);
      const file = path.join(dir, "00_meta.yaml");
      this.assertLock(id);
      writeAtomic(file, text);
      this.invalidate();
      return { id, path: dir, file };
    });
  }

  /**
   * A node argument as the tools pass it → NodeDef; wrong types are argument errors that name the field. Text is trimmed
   * (tool input); an import keeps the pack's text as it was (`trim` false), only the id is trimmed.
   */
  private normaliseInput(input: NodeDef | Record<string, unknown>, trim = true): NodeDef {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new OntologyError("node must be an object {id, class, label, …} / node 는 객체여야 합니다");
    const node = input as Record<string, unknown>;
    const text = (k: string): string | undefined => {
      const v = node[k];
      if (v === undefined || v === null) return undefined;
      if (typeof v === "number" || typeof v === "boolean") return String(v);
      if (typeof v !== "string") throw new OntologyError(`node.${k} must be a string / node.${k} 는 문자열이어야 합니다`);
      if (!v.trim()) return undefined;
      return trim || k === "id" || k === "class" ? v.trim() : v;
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
        else if (
          r &&
          typeof r === "object" &&
          !Array.isArray(r) &&
          typeof (r as { type?: unknown }).type === "string" &&
          typeof (r as { target?: unknown }).target === "string" &&
          ["string", "number", "undefined"].includes(typeof (r as { note?: unknown }).note)
        ) {
          const o = r as { type: string; target: string; note?: string | number };
          rel.push({ type: o.type.trim(), target: o.target.trim(), ...(o.note !== undefined && o.note !== "" ? { note: String(o.note) } : {}) });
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
      else if (Array.isArray(node.aliases) && node.aliases.every((a) => typeof a === "string" || typeof a === "number"))
        out.aliases = node.aliases.map((a) => String(a).trim()).filter(Boolean);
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
      throw new OntologyError(`module ${quoted(module)} is the pack's meta (vocabulary) file — nodes go to another module, e.g. added or rules / meta 파일에는 노드를 넣을 수 없습니다`);
  }

  /**
   * Insert or update nodes of a user pack (one write; validated together). Ids in `replace` that this pack defines are
   * replaced as a whole instead of merged.
   */
  upsertNodes(packId: string, nodes: NodeDef[], module?: string, opts: { replace?: ReadonlySet<string> } = {}): { results: WriteResult[]; nodes: ReturnType<Graph["describe"]>[] } {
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
        if (!ID_RE.test(n.id)) throw new OntologyError(`node.id ${quoted(n.id)} must be <PREFIX>:<Name> in ASCII, e.g. RULE:MY-RULE / id 형식 오류`);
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
        const r = upsertInFiles(files, n, { module, packTitle: oneLine(p.raw.meta.title ?? packId), replace: !!ownDef && !!opts.replace?.has(n.id) });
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
      if (!has(g.vocab.relations, type)) throw new OntologyError(`unknown relation ${quoted(type)} — known: ${Object.keys(g.vocab.relations).join(", ")} / 알 수 없는 관계`);
      const from = g.resolve(fromKey);
      let to = toKey.trim();
      try {
        to = g.resolve(toKey);
      } catch (err) {
        if (err instanceof AmbiguousNameError) throw err;
        if (!ID_RE.test(to)) throw new OntologyError(`${quoted(to)} is neither a loaded node nor a node id <PREFIX>:<Name> / 대상이 노드가 아닙니다`);
      }
      const rel: RelItem = { type, target: to, ...(note ? { note: String(note) } : {}) };
      const before = readSourceFiles(p.raw.srcDir);
      const mine = p.raw.nodes.some((x) => x.id === from);
      const r = mine ? addRelInFiles(before, from, rel) : upsertInFiles(before, { id: from, class: g.nodes.get(from)!.class, rel: [rel] }, { packTitle: oneLine(p.raw.meta.title ?? packId) });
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
      if (!r) throw new OntologyError(`${id} is not defined in pack ${quoted(packId)} (defined in: ${g.nodes.get(id)?.packs.join(", ") ?? "-"}) / 이 팩에 없는 노드입니다`);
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
        } catch (err) {
          if (err instanceof AmbiguousNameError) throw err;
          to = toKey.trim(); // a dangling target: match the id as written
        }
      }
      const before = readSourceFiles(p.raw.srcDir);
      const r = removeRelInFiles(before, from, type, to);
      if (!r || !r.removed) {
        const other = g.edges.find((e) => e.s === from && e.p === type && e.o === to);
        throw new OntologyError(
          other
            ? `${from} ${type} ${to} is stated by pack ${quoted(other.pack)}${g.pack(other.pack)?.raw.builtin ? " (built-in, read-only)" : ""}, not by ${quoted(packId)} / 다른 팩의 관계입니다`
            : `no relation ${from} ${quoted(type)} ${quoted(to)} in pack '${packId}' / 그런 관계가 없습니다`,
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
    const pack = this.userPackState(g, packId);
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
    const own = new Set(pack.raw.nodes.map((n) => n.id));
    /** Ids this call replaces as a whole (overwrite of this pack's own case, simulation or criterion). */
    const replace = new Set<string>();
    // additive unless overwrite: an explicit id that already exists is refused. Overwrite replaces the node as a whole —
    // old checks, verdict and relations do not survive unless given again — and only a node of this pack.
    const claim = (what: string, id: string) => {
      if (!ID_RE.test(id)) throw new OntologyError(`${what} ${quoted(id)} must be <PREFIX>:<Name> in ASCII / id 형식 오류`);
      if (g.nodes.has(id)) {
        if (!overwrite)
          throw new OntologyError(`${id} already exists (${g.nodes.get(id)!.packs.join(" + ")}) — pass overwrite: true to replace it, or leave the id out for a new one / 이미 있는 id 입니다`);
        if (!own.has(id))
          throw new OntologyError(
            `${id} is defined by pack ${g.nodes.get(id)!.packs.join(" + ")}, not by ${quoted(packId)} — overwrite replaces only this pack's own nodes; use another id / 다른 팩의 노드는 덮어쓰지 않습니다`,
          );
        replace.add(id);
      }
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
      const hasAssumptions = sim.assumptions !== undefined && sim.assumptions !== null && asText(sim.assumptions).trim() !== "" && !(Array.isArray(sim.assumptions) && !sim.assumptions.length);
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
      // an existing Criterion (id or exact name; other classes are not candidates) is linked; any other text becomes a
      // new Criterion node; several Criterion nodes of that name are an error that lists them
      const critId = g.findOfClass(crit, "Criterion");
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
    const r = this.upsertNodes(packId, nodes, "cases", { replace });
    return { pack: packId, case: caseId, simulation: simId ?? null, written: r.results, nodes: r.nodes };
  }

  /** A loaded node (a name that matches several is an error listing them), or a well-formed id not loaded yet. */
  private idOrRaw(g: Graph, key: string, expect?: string[]): string {
    const k = key.trim();
    try {
      return g.resolve(k, expect);
    } catch (err) {
      if (!(err instanceof AmbiguousNameError) && ID_RE.test(k)) return k; // a node id that is not defined yet (a dangling warning follows)
      throw err;
    }
  }

  build(packId: string, opts: { export?: boolean } = {}): {
    pack: string;
    ok: boolean;
    errors: Issue[];
    warnings: Issue[];
    warning_counts: Record<string, number>;
    /** All findings, present when more were found than errors / warnings list (MAX_ISSUES). */
    counts?: IssueCounts;
    paths: DistPaths | null;
  } {
    const g = this.graph();
    const p = this.packState(g, packId);
    const errors = p.issues.filter((i) => i.level === "error");
    const warnings = p.issues.filter((i) => i.level === "warning");
    const ok = p.counts.errors === 0;
    let paths: DistPaths | null = null;
    if (ok && opts.export !== false) {
      const dir = p.raw.builtin ? path.join(this.userDir, "_dist", packId) : path.join(p.raw.dir, "dist");
      paths = writeDist(g, packId, dir);
    }
    return { pack: packId, ok, errors, warnings, warning_counts: countBy(warnings), ...(p.counts.unlisted ? { counts: { ...p.counts, codes: { ...p.counts.codes } } } : {}), paths };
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
    // an id given explicitly is used as given: upper case is refused (as create_pack does), not lower-cased silently
    if (typeof opts.id === "string" && opts.id.trim() !== opts.id.trim().toLowerCase())
      throw new OntologyError(`pack id ${quoted(opts.id.trim(), 70)} must be lower case, e.g. ${quoted(opts.id.trim().toLowerCase(), 70)} / 팩 id 는 소문자로`);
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
      if (unreadable.length)
        throw new OntologyError(
          `cannot import ${srcDir} — nothing was imported / 가져오지 않았습니다:\n${unreadable
            .slice(0, 20)
            .map((f) => `- ${oneLine(f.name)}: ${fileErrorText(f)}`)
            .join("\n")}`,
        );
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
      const file = readModuleFile(abs);
      if (file.error) throw new OntologyError(`${abs}: ${fileErrorText(file)} — nothing was imported / 가져오지 않았습니다`);
      const probe = parsePack("probe", path.dirname(abs), path.dirname(abs), false, [file]);
      if (probe.metaFile) throw new OntologyError(`${abs} is the meta (vocabulary) file of a pack — import the whole pack folder instead / 팩 폴더 전체를 가져오십시오`);
      if (probe.readIssues.some((i) => i.code === "yaml" || i.code === "bad_file") || !probe.modules.length) throw notPack("a pack module (YAML with module: and nodes:)");
      // block or flow style alike: the parsed module must have a nodes list
      let data: unknown;
      try {
        data = YAML.parse(file.text, { maxAliasCount: 1000 });
      } catch {
        data = null;
      }
      if (!data || typeof data !== "object" || !Array.isArray((data as { nodes?: unknown }).nodes)) throw notPack("a pack module (it has no nodes: list)");
      const id = this.packId(opts.id ?? moduleSlug(path.basename(abs)).replace(/_/g, "-"));
      return { id, files: [file], module: path.basename(abs) };
    }
    if (/\.json$/i.test(abs)) {
      let data: Record<string, unknown> | null = null;
      const decoded = decodeModule(fs.readFileSync(abs));
      if ("error" in decoded) throw new OntologyError(`${abs}: ${fileErrorText({ name: path.basename(abs), text: "", error: decoded.error })} — nothing was imported / 가져오지 않았습니다`);
      try {
        data = JSON.parse(decoded.text) as Record<string, unknown>;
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
    if (existing?.raw.builtin) throw new OntologyError(`${quoted(id)} is the id of a built-in pack — import under another id (id: …) / 기본 팩 id 와 같습니다`);
    const dir = path.join(this.userDir, id);
    const exists = fs.existsSync(dir) || isLink(dir);
    if (exists && isLink(dir) && (opts.overwrite || !module))
      throw new OntologyError(
        `${dir} is a link (junction) to another folder — it is not replaced; update the pack at the link target, or remove the link and import again / 링크 폴더는 바꾸지 않습니다`,
      );
    let files = source.files;
    let targetSrc = dir;
    // the module's file name in the pack: an existing file whose name differs only in letter case is the same file on
    // Windows and macOS, so it counts as the same module (replaced only with overwrite, under its existing name)
    let moduleName = module;
    if (module) {
      targetSrc = existing ? existing.raw.srcDir : dir;
      const current = existing ? readSourceFiles(existing.raw.srcDir) : [{ name: "00_meta.yaml", text: metaFileText({ id, title: id, requires: this.builtinIds(g) }, today()) }];
      const same = current.find((f) => f.name.toLowerCase() === module.toLowerCase());
      if (same && !opts.overwrite)
        throw new OntologyError(`pack ${quoted(id)} already has ${nameText(same.name, 120)} — pass overwrite: true to replace it (the old file is kept in _backup) / 같은 파일이 있습니다`);
      if (same?.error) throw new OntologyError(`${oneLine(same.name)}: ${fileErrorText(same)} — nothing was imported / 가져오지 않았습니다`);
      moduleName = same?.name ?? module;
      files = [...current.filter((f) => f !== same), ...source.files.map((f) => ({ ...f, name: moduleName! }))].sort((a, b) => (a.name < b.name ? -1 : 1));
    } else if (exists && !opts.overwrite)
      throw new OntologyError(`pack ${quoted(id)} already exists in ${dir} — pass overwrite: true to replace it (the old folder is moved to _backup) / 이미 있는 팩입니다`);
    const raw = parsePack(id, dir, targetSrc, false, files);
    const cand = this.candidate(g, raw).pack(id)!;
    const errors = cand.issues.filter((i) => i.level === "error");
    const errorCount = cand.counts.errors;
    if (errorCount)
      throw new OntologyError(
        `pack ${quoted(id)} has ${errorCount} error(s) — nothing was imported / 오류가 있어 가져오지 않았습니다:\n${errors
          .slice(0, 30)
          .map((i) => `- [${i.code}] ${i.file ?? ""}${i.line ? `:${i.line}` : ""} ${i.id ?? ""}: ${i.message}`)
          .join("\n")}${errorCount > 30 ? `\n… +${errorCount - Math.min(30, errors.length)}` : ""}`,
        errors.slice(0, 200),
      );
    let backup: string | null = null;
    let onlyInPrevious: string[] = [];
    this.assertLock(id);
    if (moduleName) {
      const target = path.join(targetSrc, moduleName);
      if (fs.existsSync(target)) {
        backup = this.backupDir(id);
        fs.mkdirSync(backup, { recursive: true });
        fs.copyFileSync(target, path.join(backup, moduleName));
      }
      for (const f of files) if (f.name === moduleName || !fs.existsSync(path.join(targetSrc, f.name))) writeAtomic(path.join(targetSrc, f.name), fileText(f));
    } else {
      fs.mkdirSync(this.userDir, { recursive: true });
      // leftovers of interrupted imports of this pack by processes that are gone (the pack itself was not changed)
      // leftovers of an import of this id that was interrupted (its process is gone): this import supersedes them
      removeDeadImports(this.userDir, id);
      const tmp = path.join(this.userDir, `.import-${id}-${process.pid}`);
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      for (const f of files) fs.writeFileSync(path.join(tmp, f.name), fileText(f), "utf8");
      if (exists) {
        const names = new Set(files.map((f) => f.name));
        onlyInPrevious = filesUnder(dir).filter((f) => !names.has(f));
        backup = this.backupDir(id);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        try {
          renameRetry(dir, backup);
        } catch (err) {
          fs.rmSync(tmp, { recursive: true, force: true });
          const code = String((err as NodeJS.ErrnoException).code ?? "error");
          throw new OntologyError(
            `could not move the previous pack ${dir} aside (${code}) — nothing was changed; close programs that use the folder (editor, explorer window, sync client) and try again / 이전 팩 폴더를 옮기지 못했습니다. 아무것도 바꾸지 않았습니다`,
          );
        }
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
    const checkKinds = ownVocab && Array.isArray(ownVocab.check_kinds) ? ownVocab.check_kinds.filter((k): k is string => typeof k === "string") : [];
    // every other meta key comes back too (owner, license, description_en, created, custom keys); not what the export adds
    const extra = Object.fromEntries(
      Object.entries(meta).filter(([k]) => !["id", "title", "title_en", "description", "namespace", "prefix", "version", "requires", "check_kinds", "builtin", "exported"].includes(k)),
    );
    const metaIn: MetaInput = {
      ...(checkKinds.length ? { check_kinds: checkKinds } : {}),
      id,
      title: typeof meta.title === "string" ? meta.title : id,
      ...(typeof meta.title_en === "string" ? { title_en: meta.title_en } : {}),
      ...(typeof meta.description === "string" ? { description: meta.description } : {}),
      ...(typeof meta.namespace === "string" ? { namespace: meta.namespace } : {}),
      ...(typeof meta.prefix === "string" ? { prefix: meta.prefix } : {}),
      ...(typeof meta.version === "string" ? { version: meta.version } : {}),
      ...(Object.keys(extra).length ? { extra } : {}),
      requires: Array.isArray(meta.requires) ? meta.requires.filter((r): r is string => typeof r === "string") : this.builtinIds(g),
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
        const node = this.normaliseInput({ ...o, id: n.id }, false);
        if (!byModule.has(module)) byModule.set(module, []);
        byModule.get(module)!.push(node);
        continue;
      }
      const node: NodeDef = {
        id: n.id,
        ...(typeof n.class === "string" ? { class: n.class } : {}),
        ...(typeof n.label === "string" ? { label: n.label } : {}),
        ...(typeof n.label_en === "string" ? { label_en: n.label_en } : {}),
        ...(Array.isArray(n.aliases) ? { aliases: n.aliases.filter((a): a is string => typeof a === "string") } : {}),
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
