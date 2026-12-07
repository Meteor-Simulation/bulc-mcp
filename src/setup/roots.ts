// Where the AI clients keep their configuration — every root is injectable so tests and trial installs never touch the
// real user profile.
//
//   BULC_MCP_SETUP_HOME          the home folder (~) used for ~/.claude.json, ~/.codex, ~/.gemini, ~/.cursor
//   BULC_MCP_SETUP_APPDATA       the per-user config folder (Windows %APPDATA%, macOS ~/Library/Application Support,
//                                Linux $XDG_CONFIG_HOME or ~/.config) used for Claude Desktop and VS Code
//   BULC_MCP_SETUP_LOCALAPPDATA  Windows %LOCALAPPDATA% (packaged-app folders, install folders used for detection)
//
// When any of them is set the run is *sandboxed*: nothing outside those folders is read or written, the real `claude`
// CLI is never called (the ~/.claude.json fallback is used against the override home), PATH is not searched, and
// CODEX_HOME / CLAUDE_CONFIG_DIR / XDG_CONFIG_HOME of the real environment are ignored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SetupRoots {
  platform: NodeJS.Platform;
  home: string;
  /** Per-user config folder (see above). */
  configDir: string;
  /** Windows %LOCALAPPDATA% (other platforms: unused, set to ~/.local/share). */
  localAppData: string;
  /** Folder of Codex / ChatGPT desktop configuration ($CODEX_HOME or ~/.codex). */
  codexHome: string;
  /** Folder that holds Claude Code's .claude.json ($CLAUDE_CONFIG_DIR or ~). */
  claudeConfigDir: string;
  /** Overrides were given: no PATH lookups, no real CLIs. */
  sandboxed: boolean;
  /** PATH used to find client executables ("" when sandboxed). */
  searchPath: string;
  /** An explicit Claude Code CLI to use (BULC_MCP_SETUP_CLAUDE_CLI) — honoured even when sandboxed (tests use a fake). */
  claudeCli: string | null;
  /** Folders that hold installed applications (detection only; empty when sandboxed). */
  appFolders: string[];
}

export class RootsError extends Error {}

const nonEmpty = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined);

/** Resolve the roots from the environment (or from explicit overrides, used by tests). */
export function resolveRoots(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  overrides: Partial<SetupRoots> = {},
): SetupRoots {
  const oHome = nonEmpty(env.BULC_MCP_SETUP_HOME);
  const oConfig = nonEmpty(env.BULC_MCP_SETUP_APPDATA);
  const oLocal = nonEmpty(env.BULC_MCP_SETUP_LOCALAPPDATA);
  const sandboxed = overrides.sandboxed ?? !!(oHome || oConfig || oLocal);
  if (sandboxed && !oHome && !overrides.home) {
    throw new RootsError(
      "BULC_MCP_SETUP_APPDATA / BULC_MCP_SETUP_LOCALAPPDATA를 쓸 때는 BULC_MCP_SETUP_HOME도 지정해야 합니다(실제 사용자 폴더를 건드리지 않도록). / " +
        "Set BULC_MCP_SETUP_HOME together with BULC_MCP_SETUP_APPDATA / BULC_MCP_SETUP_LOCALAPPDATA, so that the real profile is never touched.",
    );
  }
  const home = path.resolve(overrides.home ?? oHome ?? os.homedir());
  const defaultConfig =
    platform === "win32"
      ? (!sandboxed && nonEmpty(env.APPDATA)) || path.join(home, "AppData", "Roaming")
      : platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : (!sandboxed && nonEmpty(env.XDG_CONFIG_HOME)) || path.join(home, ".config");
  const configDir = path.resolve(overrides.configDir ?? oConfig ?? defaultConfig);
  const defaultLocal =
    platform === "win32"
      ? (!sandboxed && nonEmpty(env.LOCALAPPDATA)) || path.join(home, "AppData", "Local")
      : path.join(home, ".local", "share");
  const localAppData = path.resolve(overrides.localAppData ?? oLocal ?? defaultLocal);
  const codexHome = path.resolve(overrides.codexHome ?? ((!sandboxed && nonEmpty(env.CODEX_HOME)) || path.join(home, ".codex")));
  const claudeConfigDir = path.resolve(overrides.claudeConfigDir ?? ((!sandboxed && nonEmpty(env.CLAUDE_CONFIG_DIR)) || home));
  const searchPath = overrides.searchPath ?? (sandboxed ? "" : (env.PATH ?? env.Path ?? ""));
  const claudeCli = overrides.claudeCli ?? nonEmpty(env.BULC_MCP_SETUP_CLAUDE_CLI) ?? null;
  const appFolders =
    overrides.appFolders ??
    (sandboxed
      ? []
      : platform === "win32"
        ? [nonEmpty(env.ProgramFiles), nonEmpty(env["ProgramFiles(x86)"])].filter((x): x is string => !!x)
        : platform === "darwin"
          ? ["/Applications", path.join(home, "Applications")]
          : []);
  return { platform, home, configDir, localAppData, codexHome, claudeConfigDir, sandboxed, searchPath, claudeCli, appFolders };
}

export const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

export const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Sub-folders of `dir` whose name matches `re` (read-only; [] when `dir` is missing). */
export function matchingDirs(dir: string, re: RegExp): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && re.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

/** Find an executable on the search PATH (no shell). Windows tries the given extensions in order. */
export function findOnPath(roots: SetupRoots, name: string, winExts: string[] = [".exe", ".cmd"]): string | null {
  if (!roots.searchPath) return null;
  const sep = roots.platform === "win32" ? ";" : ":";
  const dirs = roots.searchPath.split(sep).map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
  const names = roots.platform === "win32" ? winExts.map((e) => name + e) : [name];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}
