// bulc-mcp sub-commands: setup | uninstall | doctor | import-pack | help | --version
//
// stdout is free here (the MCP protocol is not running). Exit codes: 0 success, 1 failure, 2 partial success.
import readline from "node:readline/promises";
import { PKG_ROOT, readPackageVersion } from "../paths.js";
import { CLIENT_ALIASES, CLIENT_IDS, clientById, WEB_NOTES, type ClientId } from "./clients.js";
import { formatDoctor, runDoctor } from "./doctor.js";
import { runSetup, runUninstall, type ClientResult, type FileChange, type Outcome, type RunOptions } from "./engine.js";
import { formatImport, importPack } from "./importpack.js";
import { commandLine, LaunchError, maskEntry, NPX_SPEC, resolveLaunch, runningServerJs, type LaunchSpec, type ProfileChoice } from "./launch.js";
import { findGuide, writeReport } from "./report.js";
import { resolveRoots, RootsError } from "./roots.js";

class UsageError extends Error {}

const VALUE_FLAGS = new Set(["clients", "profile", "command", "server", "name", "report", "id"]);
const BOOL_FLAGS = new Set(["only-detected", "npx", "dry-run", "yes", "json", "force", "overwrite"]);
const ALLOWED: Record<string, string[]> = {
  setup: ["clients", "only-detected", "profile", "npx", "command", "server", "name", "dry-run", "yes", "json", "report", "force"],
  uninstall: ["clients", "name", "dry-run", "json", "force", "yes", "npx", "server", "command"],
  doctor: ["json", "name", "npx", "server", "command"],
  "import-pack": ["id", "overwrite", "json"],
};

interface Parsed {
  cmd: string;
  flags: Map<string, string | true>;
  positional: string[];
}

function parse(argv: string[]): Parsed {
  const [cmd = "help", ...rest] = argv;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-y") {
      flags.set("yes", true);
      continue;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = a.slice(2, eq < 0 ? undefined : eq);
    if (VALUE_FLAGS.has(key)) {
      const v = eq >= 0 ? a.slice(eq + 1) : rest[++i];
      if (v === undefined || (eq < 0 && v.startsWith("--"))) throw new UsageError(`--${key} 에 값이 필요합니다 / --${key} needs a value`);
      flags.set(key, v);
    } else if (BOOL_FLAGS.has(key)) {
      if (eq >= 0) throw new UsageError(`--${key} 는 값을 받지 않습니다 / --${key} takes no value`);
      flags.set(key, true);
    } else throw new UsageError(`알 수 없는 옵션 / unknown option: ${a}`);
  }
  const allowed = ALLOWED[cmd];
  if (allowed) for (const k of flags.keys()) if (!allowed.includes(k)) throw new UsageError(`'${cmd}'에는 --${k} 를 쓸 수 없습니다 / --${k} does not apply to '${cmd}'`);
  if (allowed && cmd !== "import-pack" && positional.length) throw new UsageError(`알 수 없는 인자 / unexpected argument: ${positional[0]}`);
  return { cmd, flags, positional };
}

const str = (p: Parsed, k: string): string | undefined => {
  const v = p.flags.get(k);
  return typeof v === "string" ? v : undefined;
};
const bool = (p: Parsed, k: string): boolean => p.flags.get(k) === true;

function parseClients(v: string | undefined): { ids: ClientId[]; explicit: boolean } {
  if (!v || v.trim().toLowerCase() === "all") return { ids: [...CLIENT_IDS], explicit: false };
  const ids: ClientId[] = [];
  for (const raw of v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (raw === "all") return { ids: [...CLIENT_IDS], explicit: false };
    const web = WEB_NOTES.find((x) => x.id === raw);
    if (web) throw new UsageError(`${web.label}: ${web.note.ko}\n${web.note.en}`);
    const id = (CLIENT_IDS as string[]).includes(raw) ? (raw as ClientId) : CLIENT_ALIASES[raw];
    if (!id) throw new UsageError(`알 수 없는 AI 앱 / unknown client: ${raw} (${CLIENT_IDS.join(", ")})`);
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) throw new UsageError("--clients가 비어 있습니다 / --clients is empty");
  return { ids, explicit: true };
}

function parseName(v: string | undefined): string {
  const name = v ?? "bulc";
  // no underscores (Gemini splits tool names on them), no dots (TOML / JSON key paths)
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name))
    throw new UsageError(`--name에는 영문자·숫자·하이픈만 씁니다 / --name may use letters, digits and hyphens only: ${name}`);
  return name;
}

function parseProfile(v: string | undefined): ProfileChoice {
  const p = (v ?? "auto").toLowerCase();
  if (p !== "auto" && p !== "full" && p !== "compact") throw new UsageError(`--profile은 auto, full, compact 중 하나입니다 / --profile must be auto, full or compact: ${v}`);
  return p;
}

const launchFrom = (p: Parsed): LaunchSpec => resolveLaunch({ npx: bool(p, "npx") || undefined, command: str(p, "command"), server: str(p, "server") });

// ── output ──────────────────────────────────────────────────────────────────────────────────────────────

const SECRET_WORD = "(?:token|secret|password|passwd|api[_-]?key|authorization|credential|cookie|session)";
const SECRET_JSON = new RegExp(`("[^"]*${SECRET_WORD}[^"]*"\\s*:\\s*")[^"]*`, "gi");
const SECRET_TOML = new RegExp(`(\\b[A-Za-z0-9_-]*${SECRET_WORD}[A-Za-z0-9_-]*\\s*=\\s*['"])[^'"]*`, "gi");
const maskLine = (s: string) => s.replace(SECRET_JSON, "$1***").replace(SECRET_TOML, "$1***");
const SECRET_ARG = new RegExp(`^([A-Za-z0-9_]*${SECRET_WORD}[A-Za-z0-9_]*=).*`, "i");
const maskArgv = (argv: string[]) => argv.map((a) => a.replace(SECRET_ARG, "$1***"));

const MARK: Record<Outcome, string> = {
  registered: "OK",
  updated: "OK",
  unchanged: "OK",
  removed: "OK",
  "not-registered": "--",
  "not-found": "--",
  kept: "--",
  conflict: "!!",
  failed: "!!",
};

function fileLines(f: FileChange, dryRun: boolean): string[] {
  const out: string[] = [];
  const tags: string[] = [];
  if (f.created && (f.action === "add" || f.action === "replace")) tags.push("새 파일 / new file");
  if (f.backup) tags.push(`백업 / backup: ${f.backup}`);
  if (f.via === "cli") tags.push("claude CLI");
  out.push(`     ${f.file}${tags.length ? ` (${tags.join(" · ")})` : ""}`);
  if (f.message && !["conflict", "error", "keep"].includes(f.action)) out.push(`     ${f.message}`);
  if (dryRun && f.cli?.length) for (const argv of f.cli) out.push(`       $ claude ${maskArgv(argv).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`);
  if (dryRun && f.diff) {
    out.push(`       @ line ${f.diff.line}`);
    for (const l of f.diff.removed) out.push(`       - ${maskLine(l)}`);
    for (const l of f.diff.added) out.push(`       + ${maskLine(l)}`);
  }
  return out;
}

function formatResults(title: string, results: ClientResult[], o: { dryRun: boolean; launch: LaunchSpec; removing: boolean; profile?: ProfileChoice }): string {
  const L: string[] = [];
  L.push(`BULC MCP ${readPackageVersion()} — ${title}${o.dryRun ? "  [미리 보기 — 아무것도 쓰지 않습니다 / dry run — nothing is written]" : ""}`);
  L.push(`  실행 명령 / launch: ${commandLine(o.launch)}`);
  if (o.profile) L.push(`  프로필 / profile: ${o.profile}${o.profile === "auto" ? " (Claude Desktop·Claude Code: full, 그 밖 / others: compact)" : ""}`);
  L.push("");
  for (const r of results) {
    const prof = !o.removing && ["registered", "updated", "unchanged"].includes(r.outcome) ? ` · profile ${r.profile}` : "";
    L.push(`[${MARK[r.outcome]}] ${r.label} — ${r.message}${prof}`);
    for (const f of r.files) if (!(o.removing && f.action === "absent")) L.push(...fileLines(f, o.dryRun));
    if (!o.removing && !o.dryRun && (r.outcome === "registered" || r.outcome === "updated")) {
      const n = clientById(r.id).next;
      L.push(`     다음 / next: ${n.ko}`);
      L.push(`                  ${n.en}`);
    }
  }
  return L.join("\n");
}

function summarize(results: ClientResult[], removing: boolean): { code: number; line: string } {
  const count = (...os: Outcome[]) => results.filter((r) => os.includes(r.outcome)).length;
  const bad = count("failed", "conflict");
  if (removing) {
    const removed = count("removed");
    const line = `요약 / summary: 지움 / removed ${removed} · 없음 / not registered ${count("not-registered")} · 남김 / kept ${count("kept")} · 실패 / failed ${bad}`;
    return { code: bad === 0 ? 0 : removed > 0 ? 2 : 1, line };
  }
  const ok = count("registered", "updated", "unchanged");
  const line =
    `요약 / summary: 등록 / registered ${count("registered")} · 고침 / updated ${count("updated")} · 그대로 / unchanged ${count("unchanged")} · ` +
    `찾지 못함 / not found ${count("not-found")} · 실패 / failed ${bad}`;
  return { code: bad === 0 && ok > 0 ? 0 : bad > 0 && ok > 0 ? 2 : 1, line };
}

function jsonResults(results: ClientResult[], dryRun: boolean) {
  return results.map((r) => ({
    id: r.id,
    label: r.label,
    detected: r.detected,
    evidence: r.evidence,
    profile: r.profile,
    outcome: r.outcome,
    message: r.message,
    files: r.files.map((f) => ({
      file: f.file,
      action: f.action,
      created: f.created,
      ownership: f.ownership ?? null,
      backup: f.backup ?? null,
      via: f.via ?? null,
      message: f.message ?? null,
      before: f.before === undefined ? null : maskEntry(f.before),
      after: f.after === undefined ? null : maskEntry(f.after),
      cli: f.cli?.map(maskArgv) ?? null,
      diff: dryRun && f.diff ? { line: f.diff.line, removed: f.diff.removed.map(maskLine), added: f.diff.added.map(maskLine) } : null,
    })),
  }));
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(question)).trim().toLowerCase();
    return a === "" || a === "y" || a === "yes" || a === "예" || a === "네" || a === "ㅇ";
  } finally {
    rl.close();
  }
}

// ── commands ────────────────────────────────────────────────────────────────────────────────────────────

async function cmdSetup(p: Parsed, removing: boolean): Promise<number> {
  const roots = resolveRoots();
  const launch = launchFrom(p);
  const { ids, explicit } = parseClients(str(p, "clients"));
  const profile = parseProfile(str(p, "profile"));
  const dryRun = bool(p, "dry-run");
  const json = bool(p, "json");
  const base: RunOptions = {
    roots,
    launch,
    name: parseName(str(p, "name")),
    clients: ids,
    explicit,
    onlyDetected: bool(p, "only-detected"),
    profile,
    dryRun,
    force: bool(p, "force"),
  };
  const run = (o: RunOptions) => (removing ? runUninstall(o) : runSetup(o));
  const title = removing ? "AI 앱 연결 해제 / Remove from AI apps" : "AI 앱 연결 / Connect AI apps";
  const shown = { launch, removing, profile: removing ? undefined : profile };

  // interactive: show the plan first and ask
  if (!dryRun && !bool(p, "yes") && !json && process.stdin.isTTY && process.stdout.isTTY) {
    const plan = run({ ...base, dryRun: true });
    if (plan.some((r) => r.files.some((f) => ["add", "update", "replace", "remove"].includes(f.action)))) {
      console.log(formatResults(title, plan, { ...shown, dryRun: true }));
      console.log("");
      if (!(await confirm("이대로 진행할까요? / Proceed? [Y/n] "))) {
        console.log("취소했습니다. 아무것도 바꾸지 않았습니다. / Cancelled — nothing was changed.");
        return 1;
      }
    }
  }

  const results = run(base);
  const s = summarize(results, removing);
  let report: string | null = null;
  const reportPath = str(p, "report");
  if (reportPath) {
    try {
      report = writeReport(reportPath, { version: readPackageVersion(), dryRun, launch: commandLine(launch), name: base.name, results, guide: findGuide(PKG_ROOT) });
    } catch (err) {
      console.error(`[!!] 결과 페이지를 쓰지 못했습니다 / could not write the report: ${(err as Error).message}`);
    }
  }
  if (json) {
    const out = {
      command: removing ? "uninstall" : "setup",
      version: readPackageVersion(),
      dryRun,
      name: base.name,
      profile: removing ? null : profile,
      sandboxed: roots.sandboxed,
      launch: { mode: launch.mode, command: launch.command, args: launch.args },
      clients: jsonResults(results, dryRun),
      web: WEB_NOTES.map((w) => ({ id: w.id, label: w.label, supported: false, note: `${w.note.ko} / ${w.note.en}` })),
      report,
      exitCode: s.code,
    };
    console.log(JSON.stringify(out, null, 2));
    return s.code;
  }
  console.log(formatResults(title, results, { ...shown, dryRun }));
  console.log("");
  console.log(s.line);
  if (!removing) {
    if (results.every((r) => r.outcome === "not-found"))
      console.log(
        "연결할 AI 앱을 찾지 못했습니다. Claude Desktop, ChatGPT 데스크톱 앱, Gemini CLI 같은 AI 앱을 설치한 뒤 다시 실행하거나 --clients로 앱을 지정하세요.\n" +
          "No supported AI app was found. Install one (Claude Desktop, the ChatGPT desktop app, Gemini CLI …) and run again, or name it with --clients.",
      );
    for (const w of WEB_NOTES) console.log(`[--] ${w.label}: ${w.note.ko}\n     ${w.note.en}`);
    if (!dryRun && s.code !== 1) console.log("BULC 데스크톱 앱이 실행 중이어야 앱 도구가 동작합니다. / The BULC desktop app must be running for its tools to work.");
  }
  if (report) console.log(`결과 페이지 / report: ${report}`);
  return s.code;
}

async function cmdDoctor(p: Parsed): Promise<number> {
  const roots = resolveRoots();
  const launch = launchFrom(p);
  const d = await runDoctor({ version: readPackageVersion(), launch, roots, name: parseName(str(p, "name")), serverJs: runningServerJs() });
  console.log(bool(p, "json") ? JSON.stringify(d, null, 2) : formatDoctor(d));
  return d.selfTest.ok ? 0 : 1;
}

async function cmdImport(p: Parsed): Promise<number> {
  if (p.positional.length !== 1) throw new UsageError("import-pack에는 폴더나 파일 경로 하나가 필요합니다 / import-pack needs one folder or file path");
  const r = await importPack(p.positional[0], { id: str(p, "id"), overwrite: bool(p, "overwrite") });
  console.log(bool(p, "json") ? JSON.stringify(r, null, 2) : formatImport(r));
  return r.ok ? 0 : 1;
}

export function helpText(version: string): string {
  return `bulc-mcp ${version} — BULC 데스크톱 앱용 MCP 서버 / MCP server for the BULC desktop app

사용법 / Usage
  bulc-mcp                       MCP 서버 실행(AI 앱이 시작합니다) / run the MCP server (the AI app starts it)
  bulc-mcp setup [options]       이 PC의 AI 앱에 등록 / register in the AI apps on this PC
  bulc-mcp uninstall [options]   등록 해제(이 서버를 가리키는 항목만) / remove the entries that start this server
  bulc-mcp doctor [--json]       연결 점검 / check-up: self-test, BULC app, AI apps, ontology packs
  bulc-mcp import-pack <dir|file> [--id x] [--overwrite]
                                 온톨로지 팩 가져오기 / import an ontology pack into the user pack folder
  bulc-mcp --version | --help

setup / uninstall 옵션 / options
  --clients <list>|all   ${CLIENT_IDS.join(", ")} (기본 / default: all)
  --only-detected        이 PC에서 찾은 앱만 / only apps found on this PC ("all"은 늘 그렇게 / always so with "all")
  --profile auto|full|compact
                         auto: Claude 앱은 full, 그 밖은 compact(도구 수 상한) / Claude apps full, others compact (tool caps)
  --npx                  npx -y ${NPX_SPEC} 로 시작하게 등록 / start the server through npx
  --command <exe>        서버를 시작할 프로그램(기본: 지금의 node) / program that starts the server (default: this node)
  --server <js>          server.js 경로(기본: 지금 실행 중인 파일) / server.js path (default: the running one)
  --name <name>          등록 이름(기본 bulc) / entry name (default bulc)
  --dry-run              바꿀 내용만 보여 줌 / show the exact change, write nothing
  --yes, -y              묻지 않고 진행 / do not ask
  --force                같은 이름의 다른 항목도 바꾸거나 지움 / also replace or remove an entry that points elsewhere
  --json                 결과를 JSON으로 / machine-readable output
  --report <file.html>   결과 페이지 저장(setup) / write an HTML result page (setup)

바꾸기 전 원래 파일은 <파일>.bulc-mcp-backup으로 남깁니다. / Each changed file is first backed up as <file>.bulc-mcp-backup.
웹 ChatGPT와 Gemini 웹 앱은 원격(HTTPS) MCP 서버만 받으므로 이 로컬 서버를 연결할 수 없습니다.
ChatGPT on the web and the Gemini web app accept only remote (HTTPS) MCP servers; use the desktop app or CLI.
종료 코드 / exit codes: 0 성공 / success · 1 실패 / failure · 2 일부 성공 / partial success`;
}

export async function runCli(argv: string[]): Promise<number> {
  const version = readPackageVersion();
  try {
    const p = parse(argv);
    switch (p.cmd) {
      case "--version":
      case "-v":
        console.log(version);
        return 0;
      case "help":
      case "--help":
      case "-h":
        console.log(helpText(version));
        return 0;
      case "setup":
        return await cmdSetup(p, false);
      case "uninstall":
        return await cmdSetup(p, true);
      case "doctor":
        return await cmdDoctor(p);
      case "import-pack":
        return await cmdImport(p);
      default:
        throw new UsageError(`알 수 없는 명령 / unknown command: ${p.cmd}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`bulc-mcp: ${err.message}\n'bulc-mcp --help'로 사용법을 보세요. / See 'bulc-mcp --help'.`);
      return 1;
    }
    if (err instanceof LaunchError || err instanceof RootsError) {
      console.error(`bulc-mcp: ${err.message}`);
      return 1;
    }
    console.error(`bulc-mcp: 예기치 않은 오류 / unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    console.error("이 내용을 https://github.com/Meteor-Simulation/bulc-mcp/issues에 알려 주세요. / Please report this at the issues page.");
    return 1;
  }
}
