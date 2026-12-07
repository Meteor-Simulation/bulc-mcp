// Plan and apply registration / removal per client. Planning reads only; applying writes with a backup, atomically.
import { addArgs, removeArgs, resolveClaudeCli, runCli, type CliCommand } from "./claudecli.js";
import { CLIENTS, type ClientDef, type ClientId, type Target } from "./clients.js";
import { backupOnce, FileError, readText, writeAtomic, type BackupLog, type TextFile } from "./fsutil.js";
import { parseConfig, removeServer as jsonRemove, serverOf, upsertServer as jsonUpsert } from "./jsonfile.js";
import {
  isBulcMcpEntry,
  makeEntry,
  ownership,
  pointsHere,
  profileFor,
  strRecord,
  type Entry,
  type LaunchSpec,
  type Ownership,
  type ProfileChoice,
  type RawEntry,
} from "./launch.js";
import type { SetupRoots } from "./roots.js";
import { readServer as tomlRead, removeServer as tomlRemove, TomlError, upsertServer as tomlUpsert } from "./toml.js";

export type FileAction = "add" | "update" | "replace" | "unchanged" | "conflict" | "error" | "remove" | "absent" | "keep";

export interface FileChange {
  file: string;
  action: FileAction;
  /** The file did not exist before. */
  created: boolean;
  before?: unknown;
  after?: unknown;
  ownership?: Ownership;
  message?: string;
  backup?: string | null;
  via?: "file" | "cli";
  /** claude CLI argv lists (planned or run). */
  cli?: string[][];
  /** Changed lines (old → new), for dry runs. */
  diff?: { removed: string[]; added: string[]; line: number };
  /** internal */
  original?: TextFile;
  newText?: string;
  entry?: Entry;
  target?: Target;
}

export type Outcome =
  | "registered"
  | "updated"
  | "unchanged"
  | "not-found"
  | "conflict"
  | "failed"
  | "removed"
  | "not-registered"
  | "kept";

export interface ClientResult {
  id: ClientId;
  label: string;
  detected: boolean;
  evidence: string[];
  profile: "full" | "compact";
  outcome: Outcome;
  files: FileChange[];
  /** Short bilingual explanation of the outcome. */
  message: string;
}

export interface RunOptions {
  roots: SetupRoots;
  launch: LaunchSpec;
  name: string;
  clients: ClientId[];
  /** The clients were named on the command line (not "all"). */
  explicit: boolean;
  onlyDetected: boolean;
  profile: ProfileChoice;
  dryRun: boolean;
  force: boolean;
}

const UNTOUCHED = "파일을 바꾸지 않았습니다. 파일을 고치거나(백업이 있으면 .bulc-mcp-backup) 다시 실행하세요. / The file was left untouched; repair it (a .bulc-mcp-backup copy may exist) and run again.";

// ── per-format document access ───────────────────────────────────────────────────────────────────────────

type ReadResult = { ok: true; present: boolean; entry: unknown; unsupported: string | null } | { ok: false; error: string };

interface Doc {
  read(text: string): ReadResult;
  upsert(text: string, eol: string, want: Record<string, unknown>, replace: boolean): string;
  remove(text: string, eol: string): string;
}

function docFor(def: ClientDef, name: string): Doc {
  if (def.format === "toml") {
    return {
      read(text) {
        try {
          const r = tomlRead(text, name);
          return { ok: true, present: r.present, entry: r.entry, unsupported: r.unsupported };
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      },
      upsert(text, eol, want, replace) {
        const base = replace ? tomlRemove(text, name) : text;
        return tomlUpsert(base, eol, name, {
          command: String(want.command),
          args: (want.args as string[]) ?? [],
          env: strRecord(want.env),
          startup_timeout_sec: Number(want.startup_timeout_sec ?? 30),
          tool_timeout_sec: Number(want.tool_timeout_sec ?? 600),
        });
      },
      remove: (text) => tomlRemove(text, name),
    };
  }
  const c = def.container;
  return {
    read(text) {
      const p = parseConfig(text, c);
      if (!p.ok) return { ok: false, error: p.error };
      const e = serverOf(p.root, c, name);
      return { ok: true, present: e !== undefined, entry: e, unsupported: null };
    },
    upsert: (text, eol, want, replace) => jsonUpsert(text, eol, c, name, want, { replace, keepExisting: def.keepExisting }),
    remove: (text, eol) => jsonRemove(text, eol, c, name),
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Lines that differ between two texts (common head and tail trimmed) — enough to show a localized edit. */
export function lineDiff(a: string, b: string): { removed: string[]; added: string[]; line: number } {
  const x = a ? a.split(/\r?\n/) : [];
  const y = b ? b.split(/\r?\n/) : [];
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0;
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  return { removed: x.slice(i, x.length - j), added: y.slice(i, y.length - j), line: i + 1 };
}

function conflictMessage(name: string, existing: unknown): string {
  const cmd = isObj(existing) && typeof existing.command === "string" ? existing.command : isObj(existing) && typeof existing.url === "string" ? existing.url : "?";
  return (
    `"${name}"이라는 이름으로 다른 MCP 서버(${cmd})가 이미 등록되어 있어 바꾸지 않았습니다. 그 항목이 필요 없으면 --force로 덮어쓰고, 아니면 --name으로 다른 이름(예: bulc-mcp)을 쓰세요. / ` +
    `Another MCP server named "${name}" (${cmd}) is already registered, so it was left alone. Use --force to replace it, or --name to choose another name (e.g. bulc-mcp).`
  );
}

// ── setup ───────────────────────────────────────────────────────────────────────────────────────────────

function planSetupFile(def: ClientDef, t: Target, o: RunOptions, profile: "full" | "compact"): FileChange | null {
  let tf: TextFile;
  try {
    tf = readText(t.file);
  } catch (err) {
    return { file: t.file, action: "error", created: false, message: (err as Error).message, target: t };
  }
  if (!tf.exists && !t.create) return null;
  const doc = docFor(def, o.name);
  const cur = doc.read(tf.text);
  if (!cur.ok) return { file: t.file, action: "error", created: false, message: `${cur.error} — ${UNTOUCHED}`, target: t };
  if (cur.unsupported) return { file: t.file, action: "conflict", created: false, message: cur.unsupported, target: t };
  const existing = cur.present ? cur.entry : undefined;
  const plat = o.roots.platform;
  const bulcLike = isObj(existing) && (pointsHere(existing as RawEntry, o.launch, plat) || isBulcMcpEntry(existing as RawEntry));
  const entry = makeEntry(o.launch, profile, bulcLike ? strRecord((existing as RawEntry).env) : {});
  const want = def.shape(entry);
  const own: Ownership | undefined = existing === undefined ? undefined : isObj(existing) ? ownership(existing as RawEntry, entry, o.launch, plat) : "foreign";
  const base: FileChange = { file: t.file, action: "unchanged", created: !tf.exists, before: existing, ownership: own, original: tf, entry, target: t };
  let action: FileAction;
  let replace = false;
  if (existing === undefined) action = "add";
  else if (own === "current") return { ...base, after: existing };
  else if (own === "this-server" || own === "bulc-mcp") action = "update";
  else if (o.force) {
    action = "replace";
    replace = true;
  } else return { ...base, action: "conflict", message: conflictMessage(o.name, existing) };
  let newText: string;
  try {
    newText = doc.upsert(tf.text, tf.eol, want, replace);
  } catch (err) {
    const msg = err instanceof TomlError ? err.message : `편집 실패 / edit failed: ${(err as Error).message}`;
    return { ...base, action: "error", message: `${msg} — ${UNTOUCHED}` };
  }
  if (newText === tf.text) return { ...base, after: existing };
  const after = doc.read(newText);
  return { ...base, action, after: after.ok ? after.entry : undefined, newText, diff: lineDiff(tf.text, newText) };
}

function writeChange(fc: FileChange, backups: BackupLog): void {
  if (fc.newText === undefined || !fc.original) return;
  const now = readText(fc.file);
  if (now.exists !== fc.original.exists || now.text !== fc.original.text)
    throw new FileError(
      `작업 중에 다른 프로그램이 ${fc.file} 을 바꿨습니다. 다시 실행하세요. / ${fc.file} was changed by another program meanwhile — run again.`,
      fc.file,
    );
  fc.backup = now.exists ? backupOnce(fc.file, backups) : null;
  writeAtomic(fc.file, fc.newText, fc.original.bom);
  fc.via = "file";
}

const CHANGING: FileAction[] = ["add", "update", "replace", "remove"];

function outcomeOf(files: FileChange[], removing: boolean): Outcome {
  if (files.some((f) => f.action === "error")) return "failed";
  if (files.some((f) => f.action === "conflict")) return "conflict";
  if (removing) {
    if (files.some((f) => f.action === "remove")) return "removed";
    if (files.some((f) => f.action === "keep")) return "kept";
    return "not-registered";
  }
  if (files.some((f) => f.action === "add" || f.action === "replace")) return "registered";
  if (files.some((f) => f.action === "update")) return "updated";
  return "unchanged";
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  registered: "등록했습니다 / registered",
  updated: "등록 정보를 고쳤습니다 / registration updated",
  unchanged: "이미 등록되어 있습니다 / already registered",
  "not-found": "이 PC에서 찾지 못해 건너뛰었습니다 / not found on this PC — skipped",
  conflict: "같은 이름의 다른 서버가 있어 건너뛰었습니다 / another server uses the name — skipped",
  failed: "실패했습니다 / failed",
  removed: "등록을 지웠습니다 / registration removed",
  "not-registered": "등록되어 있지 않습니다 / not registered",
  kept: "다른 프로그램을 가리켜 남겨 두었습니다 / points elsewhere — kept",
};

const DRY_TEXT: Partial<Record<Outcome, string>> = {
  registered: "등록할 예정입니다 / would register",
  updated: "등록 정보를 고칠 예정입니다 / would update the registration",
  removed: "등록을 지울 예정입니다 / would remove the registration",
};

export function outcomeText(o: Outcome, dryRun: boolean): string {
  return (dryRun && DRY_TEXT[o]) || OUTCOME_TEXT[o];
}

function finish(def: ClientDef, det: { installed: boolean; evidence: string[] }, profile: "full" | "compact", files: FileChange[], removing: boolean, dryRun: boolean): ClientResult {
  const outcome = outcomeOf(files, removing);
  const detail = files.find((f) => f.message && (f.action === "error" || f.action === "conflict" || f.action === "keep"))?.message;
  return {
    id: def.id,
    label: def.label,
    detected: det.installed,
    evidence: det.evidence,
    profile,
    outcome,
    files,
    message: detail ? `${outcomeText(outcome, dryRun)} — ${detail}` : outcomeText(outcome, dryRun),
  };
}

/** Plan (and unless dry-run, apply) the registration in every selected client. */
export function runSetup(o: RunOptions, backups: BackupLog = new Map()): ClientResult[] {
  const results: ClientResult[] = [];
  for (const def of CLIENTS.filter((c) => o.clients.includes(c.id))) {
    const det = def.detect(o.roots);
    const profile = profileFor(o.profile, def.fullByDefault);
    if (!det.installed && (o.onlyDetected || !o.explicit)) {
      results.push({ id: def.id, label: def.label, detected: false, evidence: [], profile, outcome: "not-found", files: [], message: outcomeText("not-found", o.dryRun) });
      continue;
    }
    const files = def.targets(o.roots, det).map((t) => planSetupFile(def, t, o, profile)).filter((f): f is FileChange => f !== null);
    const cli = def.id === "claude-code" ? resolveClaudeCli(o.roots) : null;
    for (const fc of files) {
      if (!CHANGING.includes(fc.action)) continue;
      if (cli && fc.entry) fc.cli = [...(fc.before !== undefined ? [removeArgs(o.name)] : []), addArgs(o.name, fc.entry.command, fc.entry.args, fc.entry.env)];
      if (o.dryRun) continue;
      try {
        if (cli && fc.cli) applyViaClaudeCli(def, fc, cli, o, profile, backups);
        else writeChange(fc, backups);
      } catch (err) {
        fc.action = "error";
        fc.message = (err as Error).message;
      }
    }
    results.push(finish(def, det, profile, files, false, o.dryRun));
  }
  return results;
}

/** Claude Code: `claude mcp remove/add --scope user`, verified in ~/.claude.json; falls back to editing the file. */
function applyViaClaudeCli(def: ClientDef, fc: FileChange, cli: CliCommand, o: RunOptions, profile: "full" | "compact", backups: BackupLog): void {
  let failure = "";
  for (const argv of fc.cli ?? []) {
    const r = runCli(cli, argv);
    // removing an entry that the CLI does not know (e.g. another scope) is not fatal — the add below decides
    if (!r.ok && argv[1] !== "remove") {
      failure = r.output.split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? `exit ${r.code}`;
      break;
    }
  }
  const again = planSetupFile(def, fc.target!, o, profile);
  if (!failure && again && again.action === "unchanged") {
    fc.via = "cli";
    fc.after = again.after;
    return;
  }
  // fall back to a direct edit of the file the CLI should have written
  const note = failure
    ? `claude CLI 실패(${failure}) — 파일을 직접 고쳤습니다 / the claude CLI failed (${failure}); edited the file directly`
    : "claude CLI 결과를 파일에서 확인하지 못해 파일을 직접 고쳤습니다 / could not confirm the claude CLI result in the file; edited it directly";
  if (!again) throw new Error(note);
  if (again.action === "error" || again.action === "conflict") throw new Error(again.message ?? note);
  if (again.newText !== undefined) {
    fc.original = again.original;
    fc.newText = again.newText;
    fc.after = again.after;
    writeChange(fc, backups);
  }
  fc.message = note;
}

// ── uninstall ───────────────────────────────────────────────────────────────────────────────────────────

function planRemoveFile(def: ClientDef, t: Target, o: RunOptions): FileChange | null {
  let tf: TextFile;
  try {
    tf = readText(t.file);
  } catch (err) {
    return { file: t.file, action: "error", created: false, message: (err as Error).message, target: t };
  }
  if (!tf.exists) return t.create ? { file: t.file, action: "absent", created: false, target: t } : null;
  const doc = docFor(def, o.name);
  const cur = doc.read(tf.text);
  if (!cur.ok) return { file: t.file, action: "error", created: false, message: `${cur.error} — ${UNTOUCHED}`, target: t };
  if (cur.unsupported) return { file: t.file, action: "keep", created: false, message: cur.unsupported, target: t };
  if (!cur.present) return { file: t.file, action: "absent", created: false, original: tf, target: t };
  const existing = cur.entry;
  const ours = isObj(existing) && pointsHere(existing as RawEntry, o.launch, o.roots.platform);
  const base: FileChange = { file: t.file, action: "keep", created: false, before: existing, original: tf, target: t };
  if (!ours && !o.force)
    return {
      ...base,
      message:
        `"${o.name}" 항목이 이 설치본이 아닌 다른 프로그램(또는 다른 위치의 bulc-mcp)을 가리켜 남겨 두었습니다. 지우려면 --force를 쓰세요. / ` +
        `The "${o.name}" entry starts something other than this installation, so it was kept; use --force to remove it.`,
    };
  let newText: string;
  try {
    newText = doc.remove(tf.text, tf.eol);
  } catch (err) {
    return { ...base, action: "error", message: `${(err as Error).message} — ${UNTOUCHED}` };
  }
  return { ...base, action: "remove", after: undefined, newText, diff: lineDiff(tf.text, newText) };
}

/** Plan (and unless dry-run, apply) the removal of this server's entries. */
export function runUninstall(o: RunOptions, backups: BackupLog = new Map()): ClientResult[] {
  const results: ClientResult[] = [];
  for (const def of CLIENTS.filter((c) => o.clients.includes(c.id))) {
    const det = def.detect(o.roots);
    const profile = profileFor(o.profile, def.fullByDefault);
    const files = def.targets(o.roots, det).map((t) => planRemoveFile(def, t, o)).filter((f): f is FileChange => f !== null);
    const cli = def.id === "claude-code" ? resolveClaudeCli(o.roots) : null;
    for (const fc of files) {
      if (fc.action !== "remove") continue;
      if (cli) fc.cli = [removeArgs(o.name)];
      if (o.dryRun) continue;
      try {
        if (cli) {
          const r = runCli(cli, removeArgs(o.name));
          const again = planRemoveFile(def, fc.target!, o);
          if (!again || again.action === "absent") {
            fc.via = "cli";
          } else if (again.action === "remove") {
            // the CLI did not remove it (failed, or the entry lives where the CLI does not look): edit the file
            const why = r.ok ? "" : ` (${r.output.split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? `exit ${r.code}`})`;
            fc.original = again.original;
            fc.newText = again.newText;
            fc.message = `claude CLI로 지우지 못해 파일을 직접 고쳤습니다 / the claude CLI did not remove it${why}; edited the file directly`;
            writeChange(fc, backups);
          } else throw new Error(again.message ?? "claude CLI remove failed");
        } else writeChange(fc, backups);
      } catch (err) {
        fc.action = "error";
        fc.message = (err as Error).message;
      }
    }
    results.push(finish(def, det, profile, files, true, o.dryRun));
  }
  return results;
}

// ── status (doctor) ─────────────────────────────────────────────────────────────────────────────────────

export interface ClientStatus {
  id: ClientId;
  label: string;
  detected: boolean;
  files: { file: string; exists: boolean; state: "this-server" | "other-bulc-mcp" | "foreign" | "absent" | "unreadable"; profile?: string; detail?: string }[];
}

export function clientStatus(o: Pick<RunOptions, "roots" | "launch" | "name">): ClientStatus[] {
  return CLIENTS.map((def) => {
    const det = def.detect(o.roots);
    const files = def.targets(o.roots, det).map((t) => {
      let tf: TextFile;
      try {
        tf = readText(t.file);
      } catch (err) {
        return { file: t.file, exists: true, state: "unreadable" as const, detail: (err as Error).message };
      }
      if (!tf.exists) return { file: t.file, exists: false, state: "absent" as const };
      const cur = docFor(def, o.name).read(tf.text);
      if (!cur.ok) return { file: t.file, exists: true, state: "unreadable" as const, detail: cur.error };
      if (!cur.present) return { file: t.file, exists: true, state: "absent" as const };
      const e = cur.entry as RawEntry;
      const profile = strRecord(isObj(e) ? e.env : undefined).BULC_MCP_PROFILE ?? "full";
      if (isObj(e) && pointsHere(e, o.launch, o.roots.platform)) return { file: t.file, exists: true, state: "this-server" as const, profile };
      if (isObj(e) && isBulcMcpEntry(e)) return { file: t.file, exists: true, state: "other-bulc-mcp" as const, profile };
      return { file: t.file, exists: true, state: "foreign" as const };
    });
    return { id: def.id, label: def.label, detected: det.installed, files };
  });
}
