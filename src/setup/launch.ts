// The launch entry written into each AI client, and how an existing entry is recognised as this server's.
import fs from "node:fs";
import path from "node:path";
import { BUILD_DIR } from "../paths.js";

export const NPX_SPEC = "github:Meteor-Simulation/bulc-mcp";
export const PACKAGE_NAME = "@meteor-simulation/bulc-mcp";
/** The one environment key this tool manages; every other key of an existing entry is kept. */
export const PROFILE_KEY = "BULC_MCP_PROFILE";

export type LaunchMode = "node" | "npx";
export type ProfileChoice = "auto" | "full" | "compact";

export interface LaunchSpec {
  mode: LaunchMode;
  command: string;
  args: string[];
  /** Absolute path of server.js (node mode), null for npx. */
  serverJs: string | null;
}

/** A client-neutral entry: what to start and with which environment. */
export interface Entry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export class LaunchError extends Error {}

/** Absolute path of the running server.js (resolves symlinks such as npm's global bin). */
export function runningServerJs(): string {
  const p = path.join(BUILD_DIR, "server.js");
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Inside an npx cache (npm ≥ 7 keeps packages under …/_npx/<hash>/node_modules/…)? */
export function isNpxCachePath(p: string): boolean {
  return /[\\/]_npx[\\/]/i.test(p);
}

export interface LaunchOptions {
  npx?: boolean;
  command?: string;
  server?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
  serverJs?: string;
}

export function resolveLaunch(o: LaunchOptions = {}): LaunchSpec {
  const platform = o.platform ?? process.platform;
  const running = o.serverJs ?? runningServerJs();
  const npx = o.npx ?? (!o.server && !o.command && isNpxCachePath(running));
  if (npx) {
    if (o.server || o.command)
      throw new LaunchError("--npx는 --command / --server와 함께 쓸 수 없습니다. / --npx cannot be combined with --command or --server.");
    return platform === "win32"
      ? { mode: "npx", command: "cmd", args: ["/c", "npx", "-y", NPX_SPEC], serverJs: null }
      : { mode: "npx", command: "npx", args: ["-y", NPX_SPEC], serverJs: null };
  }
  const serverJs = path.resolve(o.server ?? running);
  if (!fs.existsSync(serverJs))
    throw new LaunchError(`서버 파일이 없습니다 / server file not found: ${serverJs}`);
  const command = o.command ? (path.isAbsolute(o.command) || /[\\/]/.test(o.command) ? path.resolve(o.command) : o.command) : (o.execPath ?? process.execPath);
  return { mode: "node", command, args: [serverJs], serverJs };
}

/** auto: Claude apps get the full tool list; clients behind OpenAI/Gemini-style tool caps get the compact profile. */
export function profileFor(choice: ProfileChoice, fullByDefault: boolean): "full" | "compact" {
  if (choice === "full" || choice === "compact") return choice;
  return fullByDefault ? "full" : "compact";
}

/** The entry for one client; `keepEnv` are the environment variables of an existing bulc-mcp entry (kept, except the profile). */
export function makeEntry(launch: LaunchSpec, profile: "full" | "compact", keepEnv: Record<string, string> = {}): Entry {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(keepEnv)) if (k !== PROFILE_KEY) env[k] = v;
  if (profile === "compact") env[PROFILE_KEY] = "compact";
  return { command: launch.command, args: [...launch.args], env };
}

// ── recognising entries ─────────────────────────────────────────────────────────────────────────────────

const looksLikePath = (s: string): boolean => /^[A-Za-z]:[\\/]|^[\\/]{1,2}[^\\/]|^~[\\/]/.test(s);

function normPath(p: string, platform: NodeJS.Platform): string {
  const n = platform === "win32" ? path.win32.normalize(p).replace(/[\\/]+$/, "") : path.posix.normalize(p).replace(/\/+$/, "");
  return platform === "win32" ? n.toLowerCase() : n;
}

/** Same command / argument, comparing paths as paths (case-insensitive on Windows). */
export function sameArg(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (a === b) return true;
  if (looksLikePath(a) && looksLikePath(b)) return normPath(a, platform) === normPath(b, platform);
  if (platform === "win32") {
    // "cmd" vs "cmd.exe", "npx" vs "npx.cmd" — the same program for the client
    const strip = (s: string) => s.toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
    return strip(a) === strip(b);
  }
  return false;
}

export interface RawEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
}

export const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function strRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
  return out;
}

/** Does the existing entry start exactly what we would write (command, args, and the managed profile key)? */
export function isCurrent(existing: RawEntry, wanted: Entry, platform: NodeJS.Platform): boolean {
  if (typeof existing.command !== "string" || !sameArg(existing.command, wanted.command, platform)) return false;
  const args = strArray(existing.args);
  if (!Array.isArray(existing.args) || args.length !== existing.args.length || args.length !== wanted.args.length) return false;
  if (!args.every((a, i) => sameArg(a, wanted.args[i], platform))) return false;
  const env = strRecord(existing.env);
  for (const [k, v] of Object.entries(wanted.env)) if (env[k] !== v) return false;
  if (env[PROFILE_KEY] !== undefined && wanted.env[PROFILE_KEY] === undefined) return false;
  return true;
}

const NPX_RE = /^(?:github:)?Meteor-Simulation\/bulc-mcp(?:\.git)?(?:#.*)?$|^(?:git\+)?https:\/\/github\.com\/Meteor-Simulation\/bulc-mcp(?:\.git)?(?:#.*)?$|^@meteor-simulation\/bulc-mcp(?:@.*)?$/i;

/** Is this entry an npx launch of this package? */
export function isNpxEntry(e: RawEntry): boolean {
  return strArray(e.args).some((a) => NPX_RE.test(a.trim()));
}

/** Is this entry a node launch of the given server.js? */
export function pointsAt(e: RawEntry, serverJs: string, platform: NodeJS.Platform): boolean {
  return strArray(e.args).some((a) => looksLikePath(a) && normPath(a, platform) === normPath(serverJs, platform));
}

/** server.js paths in the entry that belong to a bulc-mcp package (read-only check of the package.json next to it). */
function bulcServerPaths(e: RawEntry): string[] {
  return strArray(e.args).filter((a) => {
    if (!looksLikePath(a) || !/server\.js$/i.test(a)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(a), "..", "package.json"), "utf8")) as { name?: string };
      return pkg.name === PACKAGE_NAME;
    } catch {
      // the folder may be gone (an old install): fall back to the file name pattern
      return /bulc-mcp[^\\/]*[\\/](?:app[\\/])?build[\\/]server\.js$/i.test(a);
    }
  });
}

/** Any launch of bulc-mcp (this copy, another install, npx). */
export function isBulcMcpEntry(e: RawEntry): boolean {
  return isNpxEntry(e) || bulcServerPaths(e).length > 0;
}

/** Points at *this* server: the same server.js, or both are npx launches of this package. */
export function pointsHere(e: RawEntry, launch: LaunchSpec, platform: NodeJS.Platform): boolean {
  if (launch.mode === "npx") return isNpxEntry(e);
  return launch.serverJs !== null && pointsAt(e, launch.serverJs, platform);
}

export type Ownership = "current" | "this-server" | "bulc-mcp" | "foreign";

/** current: identical · this-server: same server, other settings · bulc-mcp: another copy of this package · foreign: something else. */
export function ownership(e: RawEntry, wanted: Entry, launch: LaunchSpec, platform: NodeJS.Platform): Ownership {
  if (isCurrent(e, wanted, platform)) return "current";
  if (pointsHere(e, launch, platform)) return "this-server";
  if (isBulcMcpEntry(e)) return "bulc-mcp";
  return "foreign";
}

/** One line for humans: the command line of an entry. */
export function commandLine(e: RawEntry): string {
  const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  const cmd = typeof e.command === "string" ? e.command : "?";
  return [cmd, ...strArray(e.args)].map(q).join(" ");
}

const SECRET_KEY = /token|secret|password|passwd|api[_-]?key|authorization|credential|cookie|session/i;

/** A copy of an entry safe to print: values of secret-looking env keys are masked. */
export function maskEntry<T>(e: T): T {
  if (!e || typeof e !== "object" || Array.isArray(e)) return e;
  const out: Record<string, unknown> = { ...(e as Record<string, unknown>) };
  for (const key of ["env", "headers"]) {
    const v = out[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[key] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) ? "***" : x]));
    }
  }
  return out as T;
}
