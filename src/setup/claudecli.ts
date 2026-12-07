// Running the Claude Code CLI (`claude mcp add|remove`) without a shell.
//
// On Windows `claude` is either a native claude.exe (run directly) or an npm shim claude.cmd; a .cmd cannot be spawned
// without a shell, so the shim is read and the program it starts is run instead (a native .exe directly, a .js file
// with this Node). Nothing here runs when the set-up is sandboxed unless an explicit CLI is given for tests.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findOnPath, isFile, type SetupRoots } from "./roots.js";

export interface CliCommand {
  file: string;
  prefix: string[];
  /** The path that was resolved (shown to the user). */
  display: string;
}

const JS = new Set([".js", ".mjs", ".cjs"]);

function fromPath(p: string, platform: NodeJS.Platform, depth = 0): CliCommand | null {
  if (depth > 3 || !isFile(p)) return null;
  const ext = path.extname(p).toLowerCase();
  if (JS.has(ext)) return { file: process.execPath, prefix: [p], display: p };
  if (ext === ".cmd" || ext === ".bat") {
    const dir = path.dirname(p);
    let text = "";
    try {
      text = fs.readFileSync(p, "utf8");
    } catch {
      return null;
    }
    // "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" or "%~dp0\...\cli.js"
    for (const m of text.matchAll(/"%~?dp0%?\\?([^"%]+\.(?:exe|js|cjs|mjs))"/gi)) {
      const target = path.resolve(dir, m[1]);
      const r = fromPath(target, platform, depth + 1);
      if (r) return { ...r, display: target };
    }
    // npm layout fallback: <prefix>/node_modules/@anthropic-ai/claude-code/package.json → bin.claude
    try {
      const pkgDir = path.join(dir, "node_modules", "@anthropic-ai", "claude-code");
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.claude;
      if (bin) return fromPath(path.join(pkgDir, bin), platform, depth + 1);
    } catch {
      /* not an npm shim we know */
    }
    return null;
  }
  if (platform === "win32" && ext !== ".exe") return null;
  return { file: p, prefix: [], display: p };
}

/** The Claude Code CLI to run, or null (not installed, or sandboxed without an explicit CLI). */
export function resolveClaudeCli(r: SetupRoots): CliCommand | null {
  if (r.claudeCli) return fromPath(path.resolve(r.claudeCli), r.platform);
  if (r.sandboxed) return null;
  const p = findOnPath(r, "claude", [".exe", ".cmd"]);
  return p ? fromPath(p, r.platform) : null;
}

export interface CliRun {
  ok: boolean;
  code: number | null;
  output: string;
}

export function runCli(cli: CliCommand, args: string[], timeoutMs = 90_000): CliRun {
  const r = spawnSync(cli.file, [...cli.prefix, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.error) return { ok: false, code: null, output: `${r.error.message}${output ? `\n${output}` : ""}` };
  return { ok: r.status === 0, code: r.status, output };
}

/** argv of `claude mcp add --scope user <name> [-e K=V …] -- <command> <args…>` */
export function addArgs(name: string, command: string, args: string[], env: Record<string, string>): string[] {
  const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  return ["mcp", "add", "--scope", "user", name, ...e, "--", command, ...args];
}

export const removeArgs = (name: string): string[] => ["mcp", "remove", "--scope", "user", name];
