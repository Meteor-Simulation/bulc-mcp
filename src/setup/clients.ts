// The AI clients this registrar knows: how each is detected (read-only), which file it reads and the entry shape.
import path from "node:path";
import { findOnPath, isDir, isFile, matchingDirs, type SetupRoots } from "./roots.js";
import type { Entry } from "./launch.js";

export type ClientId = "claude-desktop" | "claude-code" | "chatgpt" | "gemini-cli" | "antigravity" | "cursor" | "vscode";

export const CLIENT_IDS: ClientId[] = ["claude-desktop", "claude-code", "chatgpt", "gemini-cli", "antigravity", "cursor", "vscode"];

/** Other spellings accepted by --clients. */
export const CLIENT_ALIASES: Record<string, ClientId> = {
  claude: "claude-desktop",
  "claude-app": "claude-desktop",
  claudecode: "claude-code",
  codex: "chatgpt",
  "chatgpt-desktop": "chatgpt",
  "codex-cli": "chatgpt",
  gemini: "gemini-cli",
  "google-antigravity": "antigravity",
  code: "vscode",
  "vs-code": "vscode",
};

export interface Detection {
  installed: boolean;
  /** What was found (paths), for the report. */
  evidence: string[];
}

export interface Target {
  file: string;
  /** May be created when it does not exist (the client is installed). */
  create: boolean;
}

export interface Bilingual {
  ko: string;
  en: string;
}

export interface ClientDef {
  id: ClientId;
  label: string;
  covers: Bilingual;
  /** --profile auto gives this client the full tool list (else the compact profile). */
  fullByDefault: boolean;
  format: "json" | "toml";
  container: "mcpServers" | "servers" | "mcp_servers";
  detect(r: SetupRoots): Detection;
  targets(r: SetupRoots, d: Detection): Target[];
  /** The client-specific JSON entry. */
  shape(e: Entry): Record<string, unknown>;
  /** Keys of the entry whose existing value is kept on update (user-tuned values). */
  keepExisting?: string[];
  /** What to do after registration. */
  next: Bilingual;
}

const found = (paths: (string | null | false | undefined)[]): Detection => {
  const evidence = paths.filter((p): p is string => typeof p === "string" && p.length > 0);
  return { installed: evidence.length > 0, evidence };
};
const dirIf = (p: string) => (isDir(p) ? p : null);
const fileIf = (p: string) => (isFile(p) ? p : null);
const appIf = (r: SetupRoots, ...names: string[]) => r.appFolders.flatMap((f) => names.map((n) => path.join(f, n))).find(isDir) ?? null;

const stdioEntry = (e: Entry): Record<string, unknown> => ({
  command: e.command,
  args: e.args,
  ...(Object.keys(e.env).length ? { env: e.env } : {}),
});

/** Claude Desktop config folders: <config dir>/Claude, plus the packaged (MSIX) app's private copy when it exists. */
export function claudeDesktopDirs(r: SetupRoots): { primary: string; packaged: string[] } {
  const primary = path.join(r.configDir, "Claude");
  const packaged =
    r.platform === "win32"
      ? matchingDirs(path.join(r.localAppData, "Packages"), /^Claude_/i)
          .map((p) => path.join(p, "LocalCache", "Roaming", "Claude"))
          .filter(isDir)
      : [];
  return { primary, packaged };
}

export const CLIENTS: ClientDef[] = [
  {
    id: "claude-desktop",
    label: "Claude Desktop",
    covers: { ko: "Claude 데스크톱 앱", en: "the Claude desktop app" },
    fullByDefault: true,
    format: "json",
    container: "mcpServers",
    detect(r) {
      const d = claudeDesktopDirs(r);
      return found([
        dirIf(d.primary),
        ...d.packaged,
        r.platform === "win32" && dirIf(path.join(r.localAppData, "AnthropicClaude")),
        r.platform === "win32" && matchingDirs(path.join(r.localAppData, "Packages"), /^Claude_/i)[0],
        r.platform === "darwin" && appIf(r, "Claude.app"),
      ]);
    },
    targets(r) {
      const d = claudeDesktopDirs(r);
      return [
        { file: path.join(d.primary, "claude_desktop_config.json"), create: true },
        ...d.packaged.map((p) => ({ file: path.join(p, "claude_desktop_config.json"), create: true })),
      ];
    },
    shape: stdioEntry,
    next: {
      ko: "Claude Desktop을 완전히 종료(작업 표시줄 트레이 아이콘 › 종료)한 뒤 다시 실행하세요. 설정 › 개발자(Developer)에서 bulc가 running으로 보이고, 대화 입력창의 도구 메뉴에 BULC 도구가 나타납니다.",
      en: "Quit Claude Desktop completely (tray icon › Quit) and start it again. Settings › Developer shows bulc as running, and the BULC tools appear in the tools menu of the chat box.",
    },
  },
  {
    id: "claude-code",
    label: "Claude Code",
    covers: { ko: "Claude Code (터미널·IDE)", en: "Claude Code (terminal and IDE)" },
    fullByDefault: true,
    format: "json",
    container: "mcpServers",
    detect(r) {
      return found([
        fileIf(path.join(r.claudeConfigDir, ".claude.json")),
        dirIf(path.join(r.home, ".claude")),
        r.claudeCli,
        findOnPath(r, "claude", [".exe", ".cmd"]),
      ]);
    },
    targets(r) {
      return [{ file: path.join(r.claudeConfigDir, ".claude.json"), create: true }];
    },
    shape: (e) => ({ type: "stdio", ...stdioEntry(e) }),
    next: {
      ko: "새 터미널에서 claude를 시작하고 /mcp를 입력하면 bulc가 connected로 보입니다.",
      en: "Start claude in a new terminal and type /mcp — bulc shows as connected.",
    },
  },
  {
    id: "chatgpt",
    label: "ChatGPT desktop · Codex",
    covers: {
      ko: "ChatGPT 데스크톱 앱, Codex 앱·CLI·IDE 확장(같은 설정 파일을 씁니다)",
      en: "the ChatGPT desktop app and the Codex app, CLI and IDE extension (they share one config file)",
    },
    fullByDefault: false,
    format: "toml",
    container: "mcp_servers",
    detect(r) {
      return found([
        dirIf(r.codexHome),
        r.platform === "win32" && matchingDirs(path.join(r.localAppData, "Packages"), /^OpenAI\.(ChatGPT|Codex)/i)[0],
        r.platform === "darwin" && appIf(r, "ChatGPT.app", "Codex.app"),
        findOnPath(r, "codex", [".exe", ".cmd"]),
      ]);
    },
    targets(r) {
      return [{ file: path.join(r.codexHome, "config.toml"), create: true }];
    },
    shape: (e) => ({ ...stdioEntry(e), startup_timeout_sec: 30, tool_timeout_sec: 600 }),
    next: {
      ko: "ChatGPT 데스크톱 앱(또는 Codex 앱)을 다시 시작한 뒤 설정 › MCP 서버(Settings › MCP servers)에서 bulc를 확인하세요. Codex CLI는 새로 시작하면 /mcp에 보이고, IDE의 Codex 확장은 'Restart extension' 뒤에 보입니다.",
      en: "Restart the ChatGPT desktop app (or the Codex app) and look under Settings › MCP servers. The Codex CLI lists it under /mcp after a restart; the IDE extension after 'Restart extension'.",
    },
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI",
    covers: { ko: "Gemini CLI (터미널)", en: "the Gemini CLI (terminal)" },
    fullByDefault: false,
    format: "json",
    container: "mcpServers",
    detect(r) {
      return found([fileIf(path.join(r.home, ".gemini", "settings.json")), findOnPath(r, "gemini", [".exe", ".cmd"])]);
    },
    targets(r) {
      return [{ file: path.join(r.home, ".gemini", "settings.json"), create: true }];
    },
    shape: (e) => ({ ...stdioEntry(e), timeout: 600000 }),
    keepExisting: ["timeout"],
    next: {
      ko: "gemini를 새로 시작하고 /mcp를 입력하면 bulc와 도구 목록이 보입니다. 신뢰하지 않은 폴더에서는 MCP 서버가 시작되지 않으니, 작업 폴더를 신뢰(trust)하세요.",
      en: "Start gemini again and type /mcp to see bulc and its tools. MCP servers do not start in untrusted folders — trust your working folder.",
    },
  },
  {
    id: "antigravity",
    label: "Google Antigravity",
    covers: { ko: "Google Antigravity 에이전트", en: "the Google Antigravity agent" },
    fullByDefault: false,
    format: "json",
    container: "mcpServers",
    detect(r) {
      return found([
        fileIf(path.join(r.home, ".gemini", "config", "mcp_config.json")),
        fileIf(path.join(r.home, ".gemini", "antigravity", "mcp_config.json")),
        dirIf(path.join(r.home, ".gemini", "antigravity")),
        dirIf(path.join(r.configDir, "Antigravity")),
        r.platform === "win32" && dirIf(path.join(r.localAppData, "Programs", "Antigravity")),
        r.platform === "darwin" && appIf(r, "Antigravity.app"),
      ]);
    },
    targets(r) {
      const files = [path.join(r.home, ".gemini", "config", "mcp_config.json"), path.join(r.home, ".gemini", "antigravity", "mcp_config.json")];
      const existing = files.filter(isFile);
      return existing.length ? existing.map((file) => ({ file, create: false })) : [{ file: files[0], create: true }];
    },
    shape: stdioEntry,
    next: {
      ko: "Antigravity를 다시 시작한 뒤 에이전트 패널의 … 메뉴 › MCP Servers › Manage MCP Servers에서 bulc를 확인하세요(목록 새로 고침).",
      en: "Restart Antigravity, then open the agent panel's … menu › MCP Servers › Manage MCP Servers and refresh — bulc is listed.",
    },
  },
  {
    id: "cursor",
    label: "Cursor",
    covers: { ko: "Cursor 편집기", en: "the Cursor editor" },
    fullByDefault: false,
    format: "json",
    container: "mcpServers",
    detect(r) {
      return found([
        dirIf(path.join(r.home, ".cursor")),
        dirIf(path.join(r.configDir, "Cursor")),
        r.platform === "win32" && dirIf(path.join(r.localAppData, "Programs", "cursor")),
        r.platform === "darwin" && appIf(r, "Cursor.app"),
      ]);
    },
    targets(r) {
      return [{ file: path.join(r.home, ".cursor", "mcp.json"), create: true }];
    },
    shape: stdioEntry,
    next: {
      ko: "Cursor 설정 › MCP(Tools & MCP)에서 bulc가 켜져 있는지 확인하세요. 보이지 않으면 Cursor를 다시 시작하세요.",
      en: "Open Cursor Settings › MCP (Tools & MCP) and make sure bulc is enabled; restart Cursor if it is not listed.",
    },
  },
  {
    id: "vscode",
    label: "VS Code",
    covers: { ko: "VS Code (Copilot 채팅 에이전트 모드)", en: "VS Code (Copilot Chat agent mode)" },
    fullByDefault: false,
    format: "json",
    container: "servers",
    detect(r) {
      return found([
        dirIf(path.join(r.configDir, "Code", "User")),
        r.platform === "win32" && dirIf(path.join(r.localAppData, "Programs", "Microsoft VS Code")),
        r.platform === "darwin" && appIf(r, "Visual Studio Code.app"),
      ]);
    },
    targets(r) {
      return [{ file: path.join(r.configDir, "Code", "User", "mcp.json"), create: true }];
    },
    shape: (e) => ({ type: "stdio", ...stdioEntry(e) }),
    next: {
      ko: "VS Code에서 명령 팔레트(Ctrl+Shift+P) › 'MCP: List Servers'로 bulc를 시작하고, Copilot 채팅을 Agent 모드로 두면 도구 아이콘에 BULC 도구가 보입니다.",
      en: "In VS Code run 'MCP: List Servers' from the Command Palette (Ctrl+Shift+P) and start bulc; in Copilot Chat agent mode the BULC tools appear under the tools icon.",
    },
  },
];

export const clientById = (id: ClientId): ClientDef => CLIENTS.find((c) => c.id === id)!;

/** Web apps that cannot use a local server — reported, never configured. */
export const WEB_NOTES: { id: string; label: string; note: Bilingual }[] = [
  {
    id: "chatgpt-web",
    label: "ChatGPT (web, chatgpt.com)",
    note: {
      ko: "웹 ChatGPT는 인터넷에 공개된 원격(HTTPS) MCP 서버만 연결합니다. BULC MCP는 이 PC에서 BULC 앱과 함께 동작하는 로컬 서버라서 웹에서는 쓸 수 없습니다 — ChatGPT 데스크톱 앱을 쓰세요.",
      en: "ChatGPT on the web connects only to remote (HTTPS) MCP servers on the internet. BULC MCP is a local server that works next to the BULC app on this PC, so it is not available on the web — use the ChatGPT desktop app.",
    },
  },
  {
    id: "gemini-web",
    label: "Gemini (web app)",
    note: {
      ko: "Gemini 웹 앱도 원격 MCP 주소만 받습니다. 이 PC의 BULC와 함께 쓰려면 Gemini CLI나 Google Antigravity를 쓰세요.",
      en: "The Gemini web app also accepts only remote MCP URLs. To work with BULC on this PC use the Gemini CLI or Google Antigravity.",
    },
  },
];
