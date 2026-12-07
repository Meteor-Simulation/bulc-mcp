// The set-up CLI (setup | uninstall | doctor | import-pack) and its file editors — always against temp homes
// (BULC_MCP_SETUP_HOME / _APPDATA / _LOCALAPPDATA), never the real user profile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { parseConfig, removeServer as jsonRemove, upsertServer as jsonUpsert } from "../build/setup/jsonfile.js";
import { isNpxCachePath, makeEntry, ownership, resolveLaunch } from "../build/setup/launch.js";
import { resolveRoots } from "../build/setup/roots.js";
import { readServer, removeServer as tomlRemove, scanToml, tomlString, upsertServer as tomlUpsert } from "../build/setup/toml.js";
import { DEAD_URL, ROOT, SERVER } from "./helpers.mjs";

const FIX = path.join(ROOT, "test", "fixtures", "setup");
const SERVER_REAL = fs.realpathSync(SERVER);
const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

/** A temp profile. `installed` lists clients whose folders exist (so they are detected). */
function sandbox(installed = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bulc-mcp-setup-"));
  temps.push(dir);
  const sb = { dir, home: path.join(dir, "home"), appdata: path.join(dir, "appdata"), local: path.join(dir, "local") };
  for (const p of [sb.home, sb.appdata, sb.local]) fs.mkdirSync(p, { recursive: true });
  const mk = (...p) => fs.mkdirSync(path.join(...p), { recursive: true });
  for (const c of installed) {
    if (c === "claude-desktop") mk(sb.appdata, "Claude");
    if (c === "claude-code") mk(sb.home, ".claude");
    if (c === "chatgpt") mk(sb.home, ".codex");
    if (c === "gemini-cli") {
      mk(sb.home, ".gemini");
      fs.writeFileSync(path.join(sb.home, ".gemini", "settings.json"), '{\n  "ui": {\n    "theme": "Default"\n  }\n}\n');
    }
    if (c === "antigravity") mk(sb.home, ".gemini", "antigravity");
    if (c === "cursor") mk(sb.home, ".cursor");
    if (c === "vscode") mk(sb.appdata, "Code", "User");
  }
  sb.files = {
    "claude-desktop": path.join(sb.appdata, "Claude", "claude_desktop_config.json"),
    "claude-code": path.join(sb.home, ".claude.json"),
    chatgpt: path.join(sb.home, ".codex", "config.toml"),
    "gemini-cli": path.join(sb.home, ".gemini", "settings.json"),
    antigravity: path.join(sb.home, ".gemini", "config", "mcp_config.json"),
    cursor: path.join(sb.home, ".cursor", "mcp.json"),
    vscode: path.join(sb.appdata, "Code", "User", "mcp.json"),
  };
  return sb;
}

const ALL = ["claude-desktop", "claude-code", "chatgpt", "gemini-cli", "antigravity", "cursor", "vscode"];

function run(sb, args, extraEnv = {}) {
  const env = { ...process.env };
  for (const k of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "BULC_MCP_SETUP_CLAUDE_CLI", "BULC_MCP_ONTOLOGY_DIR"]) delete env[k];
  const r = spawnSync(process.execPath, [SERVER, ...args], {
    encoding: "utf8",
    timeout: 180_000,
    env: {
      ...env,
      BULC_MCP_SETUP_HOME: sb.home,
      BULC_MCP_SETUP_APPDATA: sb.appdata,
      BULC_MCP_SETUP_LOCALAPPDATA: sb.local,
      BULC_BRIDGE_URL: DEAD_URL,
      BULC_BRIDGE_DISCOVERY_FILE: "0",
      BULC_MCP_WATCH_MS: "0",
      ...extraEnv,
    },
  });
  return {
    code: r.status,
    out: r.stdout,
    err: r.stderr,
    json() {
      return JSON.parse(r.stdout);
    },
  };
}

const readJson = (f) => parseConfig(fs.readFileSync(f, "utf8"), "x").root;
const outcomes = (j) => Object.fromEntries(j.clients.map((c) => [c.id, c.outcome]));

/** Every file under dir with its bytes — to prove that nothing was written. */
function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[path.relative(dir, p) + "/"] = "";
        walk(p);
      } else out[path.relative(dir, p)] = fs.readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

const WANT = { command: "C:\\Tools\\node.exe", args: ["C:\\Program Files\\bulc mcp\\app\\build\\server.js"], env: { BULC_MCP_PROFILE: "compact" }, startup_timeout_sec: 30, tool_timeout_sec: 600 };

// ── TOML ────────────────────────────────────────────────────────────────────────────────────────────────

describe("config.toml editing (ChatGPT desktop / Codex)", () => {
  const lf = fs.readFileSync(path.join(FIX, "codex-config.toml"), "utf8").replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");

  test("statements concatenate back to the exact text", () => {
    for (const t of [lf, crlf]) {
      const st = scanToml(t);
      assert.equal(st.map((s) => t.slice(s.start, s.end)).join(""), t);
      assert.ok(st.some((s) => s.kind === "header" && s.path.join(".") === "mcp_servers.quoted name"));
    }
    // the header-like line inside the multi-line string is not a table
    assert.equal(readServer(lf, "bulc").present, false);
  });

  test("adding the table leaves every other byte alone and removing it restores the file exactly", () => {
    for (const [t, eol] of [
      [lf, "\n"],
      [crlf, "\r\n"],
    ]) {
      const up = tomlUpsert(t, eol, "bulc", WANT);
      const at = up.indexOf("[mcp_servers.bulc]");
      assert.ok(at > t.indexOf('[mcp_servers."quoted name"]'), "goes after the last mcp_servers table");
      assert.ok(at < up.indexOf("# comment that belongs to the next table"));
      assert.equal(up.slice(0, at - eol.length), t.slice(0, at - eol.length));
      if (eol === "\r\n") assert.ok(!/[^\r]\n/.test(up), "CRLF file stays CRLF");
      const r = readServer(up, "bulc");
      assert.deepEqual(r.entry, { command: WANT.command, args: WANT.args, startup_timeout_sec: 30, tool_timeout_sec: 600, env: WANT.env });
      assert.match(up, /command = 'C:\\Tools\\node\.exe'/, "TOML literal strings for Windows paths");
      assert.equal(tomlRemove(up, "bulc"), t, "uninstall restores the original bytes");
      assert.equal(tomlUpsert(up, eol, "bulc", WANT), up, "the same entry again changes nothing");
    }
  });

  test("an update rewrites only [mcp_servers.bulc] and keeps keys, comments and sub-tables the user added", () => {
    const mine =
      lf.replace("# comment that belongs", "[mcp_servers.bulc]\n# my note\ncommand = 'old.exe'\nargs = ['old.js']\nenabled = false\ntool_timeout_sec = 1200\n\n" +
        "[mcp_servers.bulc.env]\nBULC_BRIDGE_URL = \"http://127.0.0.1:8790\"\nBULC_MCP_PROFILE = \"compact\"\n\n[mcp_servers.bulc.tools.bulc_plan_check]\napproval_mode = \"approve\"\n\n# comment that belongs");
    const want = { ...WANT, env: { BULC_BRIDGE_URL: "http://127.0.0.1:8790" } };
    const up = tomlUpsert(mine, "\n", "bulc", want);
    const head = mine.slice(0, mine.indexOf("[mcp_servers.bulc]"));
    const tail = mine.slice(mine.indexOf("# comment that belongs"));
    assert.ok(up.startsWith(head) && up.endsWith(tail), "bytes before and after the table are identical");
    const e = readServer(up, "bulc").entry;
    assert.equal(e.command, WANT.command);
    assert.deepEqual(e.args, WANT.args);
    assert.equal(e.enabled, false);
    assert.equal(e.tool_timeout_sec, 1200, "a tuned timeout is kept");
    assert.equal(e.startup_timeout_sec, 30);
    assert.deepEqual(e.env, { BULC_BRIDGE_URL: "http://127.0.0.1:8790" }, "the profile key goes, other env keys stay");
    assert.equal(e.tools.bulc_plan_check.approval_mode, "approve");
    assert.match(up, /# my note/);
  });

  test("forms it does not rewrite are refused, malformed files throw", () => {
    const inline = 'x = 1\n\n[mcp_servers]\nbulc = { command = "x" }\n';
    assert.ok(readServer(inline, "bulc").unsupported);
    assert.throws(() => tomlUpsert(inline, "\n", "bulc", WANT), /form this tool does not edit/);
    assert.throws(() => tomlRemove('mcp_servers.bulc.command = "x"\n', "bulc"), /form this tool does not edit/);
    assert.throws(() => scanToml('[mcp_servers.bulc\ncommand = "x"\n'), /TOML syntax error/);
    assert.throws(() => scanToml('a = "unterminated\n'), /TOML syntax error/);
    assert.equal(tomlUpsert("", "\n", "bulc", WANT).split("\n")[0], "[mcp_servers.bulc]");
  });

  test("strings: literal for paths, basic with escapes when needed", () => {
    assert.equal(tomlString("C:\\a b\\x.exe"), "'C:\\a b\\x.exe'");
    assert.equal(tomlString("it's"), '"it\'s"');
    assert.equal(tomlString('a\\"b\'\n'), '"a\\\\\\"b\'\\n"');
  });
});

// ── JSON ────────────────────────────────────────────────────────────────────────────────────────────────

describe("JSON / JSONC editing", () => {
  const jsonc = fs.readFileSync(path.join(FIX, "cursor-mcp.jsonc"), "utf8").replace(/\r\n/g, "\n");
  const entry = { command: "node", args: ["server.js"], env: { BULC_MCP_PROFILE: "compact" } };

  test("comments, tabs, trailing commas and neighbouring entries survive an insert and a removal", () => {
    const up = jsonUpsert(jsonc, "\n", "mcpServers", "bulc", entry);
    for (const line of jsonc.split("\n").filter((l) => /alpha|beta|first server|Synthetic|remote server/.test(l))) assert.ok(up.includes(line), `kept: ${line}`);
    assert.match(up, /\n\t\t"bulc": \{\n\t\t\t"command": "node",/, "tab indentation of the file is used");
    const p = parseConfig(up, "mcpServers");
    assert.ok(p.ok);
    assert.deepEqual(p.root.mcpServers.bulc, entry);
    const down = jsonRemove(up, "\n", "mcpServers", "bulc");
    for (const line of jsonc.split("\n").filter((l) => /alpha|beta|first server|Synthetic|remote server/.test(l))) assert.ok(down.includes(line), `kept: ${line}`);
    assert.equal(parseConfig(down, "mcpServers").root.mcpServers.bulc, undefined);
  });

  test("an update changes only managed fields and keeps the user's own keys", () => {
    const text = '{\n  "mcpServers": {\n    "bulc": {\n      "command": "old",\n      "args": ["a.js"],\n      "disabled": false,\n      "env": { "BULC_MCP_PROFILE": "compact", "BULC_BRIDGE_URL": "http://127.0.0.1:8790" },\n      "timeout": 30000\n    }\n  }\n}\n';
    const up = jsonUpsert(text, "\n", "mcpServers", "bulc", { command: "node", args: ["b.js"], env: { BULC_BRIDGE_URL: "http://127.0.0.1:8790" }, timeout: 600000 }, { keepExisting: ["timeout"] });
    const e = parseConfig(up, "mcpServers").root.mcpServers.bulc;
    assert.deepEqual(e, { command: "node", args: ["b.js"], disabled: false, env: { BULC_BRIDGE_URL: "http://127.0.0.1:8790" }, timeout: 30000 });
  });

  test("empty files count as {}; broken files are reported, not repaired", () => {
    const fresh = jsonUpsert("", "\n", "mcpServers", "bulc", entry);
    assert.deepEqual(JSON.parse(fresh), { mcpServers: { bulc: entry } });
    assert.ok(fresh.endsWith("}\n"));
    assert.equal(parseConfig('{ "mcpServers": { ', "mcpServers").ok, false);
    assert.equal(parseConfig('{ "mcpServers": [] }', "mcpServers").ok, false);
    assert.equal(parseConfig("[]", "mcpServers").ok, false);
  });

  test("removing the last entry drops the container setup added (byte-identical); a commented container stays", () => {
    for (const [text, eol] of [['{\n  "selectedAuthType": "oauth-personal",\n  "theme": "Default"\n}\n', "\n"], ['{\r\n\t"theme": "Default"\r\n}\r\n', "\r\n"]]) {
      const up = jsonUpsert(text, eol, "mcpServers", "bulc", entry);
      assert.deepEqual(parseConfig(up, "mcpServers").root.mcpServers.bulc, entry);
      assert.equal(jsonRemove(up, eol, "mcpServers", "bulc"), text);
    }
    const created = jsonUpsert("", "\n", "servers", "bulc", entry);
    assert.deepEqual(JSON.parse(jsonRemove(created, "\n", "servers", "bulc")), {});
    // setup inserts right after "{", so a comment the user kept in the container sits after our entry
    const commented = jsonUpsert('{\n  "mcpServers": {\n    // my servers go here\n  }\n}\n', "\n", "mcpServers", "bulc", entry);
    assert.deepEqual(parseConfig(commented, "mcpServers").root.mcpServers.bulc, entry);
    const down = jsonRemove(commented, "\n", "mcpServers", "bulc");
    assert.match(down, /"mcpServers": \{\s*\/\/ my servers go here\s*\}/);
    assert.deepEqual(parseConfig(down, "mcpServers").root, { mcpServers: {} });
  });
});

// ── launch entries and ownership ────────────────────────────────────────────────────────────────────────

describe("launch entry and ownership", () => {
  test("npx cache detection and the Windows npx form", () => {
    assert.equal(isNpxCachePath("C:\\x\\npm-cache\\_npx\\ab12\\node_modules\\@meteor-simulation\\bulc-mcp\\build\\server.js"), true);
    assert.equal(isNpxCachePath("/var/cache/npm/_npx/ab12/node_modules/x/build/server.js"), true);
    assert.equal(isNpxCachePath(SERVER_REAL), false);
    assert.deepEqual(resolveLaunch({ npx: true, platform: "win32" }).args, ["/c", "npx", "-y", "github:Meteor-Simulation/bulc-mcp"]);
    assert.equal(resolveLaunch({ npx: true, platform: "win32" }).command, "cmd");
    assert.deepEqual(resolveLaunch({ npx: true, platform: "linux" }), { mode: "npx", command: "npx", args: ["-y", "github:Meteor-Simulation/bulc-mcp"], serverJs: null });
    assert.throws(() => resolveLaunch({ server: path.join(os.tmpdir(), "no-such-dir-bulc", "server.js") }), /server file not found/);
  });

  test("current / this-server / bulc-mcp / foreign", () => {
    const launch = resolveLaunch({ serverJs: SERVER_REAL, platform: "win32", execPath: "C:\\Node\\node.exe" });
    const want = makeEntry(launch, "compact", { BULC_BRIDGE_URL: "http://127.0.0.1:1", BULC_MCP_PROFILE: "full" });
    assert.deepEqual(want.env, { BULC_BRIDGE_URL: "http://127.0.0.1:1", BULC_MCP_PROFILE: "compact" });
    const same = { command: "c:\\node\\NODE.EXE", args: [SERVER_REAL.toUpperCase()], env: want.env };
    if (process.platform === "win32") assert.equal(ownership(same, want, launch, "win32"), "current", "paths compare case-insensitively on Windows");
    assert.equal(ownership({ command: "C:\\Node\\node.exe", args: [SERVER_REAL] }, want, launch, "win32"), "this-server");
    assert.equal(ownership({ command: "cmd", args: ["/c", "npx", "-y", "github:Meteor-Simulation/bulc-mcp"] }, want, launch, "win32"), "bulc-mcp");
    assert.equal(ownership({ command: "npx", args: ["-y", "@meteor-simulation/bulc-mcp@4.2.0"] }, want, launch, "win32"), "bulc-mcp");
    assert.equal(ownership({ command: "python", args: ["bulc.py"] }, want, launch, "win32"), "foreign");
  });

  test("roots: overrides sandbox everything, partial overrides are refused", () => {
    const r = resolveRoots({ BULC_MCP_SETUP_HOME: "/tmp/h", CODEX_HOME: "/real/codex", CLAUDE_CONFIG_DIR: "/real/claude", PATH: "/usr/bin" }, "linux");
    assert.equal(r.sandboxed, true);
    assert.equal(r.codexHome, path.resolve("/tmp/h/.codex"));
    assert.equal(r.claudeConfigDir, path.resolve("/tmp/h"));
    assert.equal(r.configDir, path.resolve("/tmp/h/.config"));
    assert.equal(r.searchPath, "");
    assert.equal(resolveRoots({ BULC_MCP_SETUP_HOME: "/tmp/h" }, "darwin").configDir, path.resolve("/tmp/h/Library/Application Support"));
    assert.throws(() => resolveRoots({ BULC_MCP_SETUP_APPDATA: "/tmp/a" }, "win32"), /BULC_MCP_SETUP_HOME/);
    const real = resolveRoots({ CODEX_HOME: "/x/codex", PATH: "/usr/bin" }, "linux");
    assert.equal(real.sandboxed, false);
    assert.equal(real.codexHome, path.resolve("/x/codex"));
  });
});

// ── the CLI against temp homes ──────────────────────────────────────────────────────────────────────────

describe("setup / uninstall in a temp home", () => {
  test("fresh files: every installed client gets its entry, with the right shape and profile", () => {
    const sb = sandbox(ALL);
    fs.rmSync(sb.files["gemini-cli"]); // detected through the folder? no — Gemini CLI is detected by settings.json
    const r = run(sb, ["setup", "--yes", "--json"]);
    const j = r.json();
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(j.sandboxed, true);
    assert.equal(outcomes(j)["gemini-cli"], "not-found");
    for (const id of ALL.filter((x) => x !== "gemini-cli")) assert.equal(outcomes(j)[id], "registered", id);
    const base = { command: process.execPath, args: [SERVER_REAL] };
    assert.deepEqual(readJson(sb.files["claude-desktop"]).mcpServers.bulc, base, "Claude Desktop: full profile, no env");
    assert.deepEqual(readJson(sb.files["claude-code"]).mcpServers.bulc, { type: "stdio", ...base });
    assert.deepEqual(readJson(sb.files.antigravity).mcpServers.bulc, { ...base, env: { BULC_MCP_PROFILE: "compact" } }, "Antigravity: new file in ~/.gemini/config");
    assert.deepEqual(readJson(sb.files.cursor).mcpServers.bulc, { ...base, env: { BULC_MCP_PROFILE: "compact" } });
    assert.deepEqual(readJson(sb.files.vscode).servers.bulc, { type: "stdio", ...base, env: { BULC_MCP_PROFILE: "compact" } });
    const toml = readServer(fs.readFileSync(sb.files.chatgpt, "utf8"), "bulc").entry;
    assert.deepEqual(toml, { ...base, startup_timeout_sec: 30, tool_timeout_sec: 600, env: { BULC_MCP_PROFILE: "compact" } });
    assert.ok(!fs.existsSync(sb.files["gemini-cli"]), "a client that is not installed is not touched");
    // new files need no backup
    assert.ok(!fs.readdirSync(path.join(sb.home, ".cursor")).some((f) => f.endsWith(".bulc-mcp-backup")));

    // naming the client explicitly creates its file
    const g = run(sb, ["setup", "--clients", "gemini", "--yes", "--json"]);
    assert.equal(g.code, 0);
    assert.deepEqual(readJson(sb.files["gemini-cli"]).mcpServers.bulc, { ...base, env: { BULC_MCP_PROFILE: "compact" }, timeout: 600000 });
    // … unless --only-detected
    fs.rmSync(sb.files["gemini-cli"]);
    const g2 = run(sb, ["setup", "--clients", "gemini-cli", "--only-detected", "--yes", "--json"]);
    assert.equal(g2.code, 1);
    assert.equal(outcomes(g2.json())["gemini-cli"], "not-found");
  });

  test("re-running is idempotent: nothing is written the second time", () => {
    const sb = sandbox(ALL);
    assert.equal(run(sb, ["setup", "--yes", "--json"]).code, 0);
    const before = tree(sb.dir);
    const r = run(sb, ["setup", "--yes", "--json"]);
    assert.equal(r.code, 0);
    for (const c of r.json().clients) assert.equal(c.outcome, "unchanged", c.id);
    assert.deepEqual(tree(sb.dir), before);
  });

  test("existing files keep their other servers and comments; each changed file is backed up once", () => {
    const sb = sandbox(["chatgpt", "cursor", "gemini-cli"]);
    const toml = fs.readFileSync(path.join(FIX, "codex-config.toml"));
    const jsonc = fs.readFileSync(path.join(FIX, "cursor-mcp.jsonc"));
    fs.writeFileSync(sb.files.chatgpt, toml);
    fs.writeFileSync(sb.files.cursor, jsonc);
    const gemini = fs.readFileSync(sb.files["gemini-cli"]);
    const r = run(sb, ["setup", "--yes", "--json"]);
    assert.equal(r.code, 0, r.out);
    const j = r.json();
    assert.equal(outcomes(j).cursor, "registered");
    assert.deepEqual(fs.readFileSync(sb.files.chatgpt + ".bulc-mcp-backup"), toml);
    assert.deepEqual(fs.readFileSync(sb.files.cursor + ".bulc-mcp-backup"), jsonc);
    assert.deepEqual(fs.readFileSync(sb.files["gemini-cli"] + ".bulc-mcp-backup"), gemini);
    const cursor = fs.readFileSync(sb.files.cursor, "utf8");
    for (const s of ["// Synthetic Cursor", "/* first server */", '"alpha": { "command": "alpha-server", "args": ["--x"] },', "// remote server"]) assert.ok(cursor.includes(s), s);
    const after = fs.readFileSync(sb.files.chatgpt, "utf8");
    assert.equal(tomlRemove(after, "bulc"), toml.toString("utf8").replace(/^\ufeff/, ""));
    assert.equal(readJson(sb.files["gemini-cli"]).ui.theme, "Default");
    const files = j.clients.find((c) => c.id === "cursor").files;
    assert.equal(files[0].backup, sb.files.cursor + ".bulc-mcp-backup");
  });

  test("uninstall removes only this server's entries; another server named bulc is kept unless --force", () => {
    const sb = sandbox(ALL);
    fs.writeFileSync(sb.files.vscode, '{\n  "servers": {\n    "bulc": { "command": "someone-else" },\n    "keep": { "command": "x" }\n  }\n}\n');
    const s = run(sb, ["setup", "--yes", "--json"]);
    assert.equal(s.code, 2, "partial success: one client has a name conflict");
    const j = s.json();
    assert.equal(outcomes(j).vscode, "conflict");
    assert.match(j.clients.find((c) => c.id === "vscode").message, /--force/);
    assert.equal(readJson(sb.files.vscode).servers.bulc.command, "someone-else");

    fs.writeFileSync(sb.files.cursor, JSON.stringify({ mcpServers: { other: { command: "x" }, ...readJson(sb.files.cursor).mcpServers } }, null, 2));
    const u = run(sb, ["uninstall", "--yes", "--json"]);
    assert.equal(u.code, 0, u.out);
    const uj = u.json();
    for (const id of ALL.filter((x) => x !== "vscode" && x !== "gemini-cli")) assert.equal(outcomes(uj)[id], "removed", id);
    assert.equal(outcomes(uj)["gemini-cli"], "removed");
    assert.equal(outcomes(uj).vscode, "kept");
    assert.deepEqual(readJson(sb.files.cursor).mcpServers, { other: { command: "x" } });
    assert.equal(readJson(sb.files.vscode).servers.bulc.command, "someone-else");
    assert.equal(readServer(fs.readFileSync(sb.files.chatgpt, "utf8"), "bulc").present, false);

    const f = run(sb, ["uninstall", "--clients", "vscode", "--force", "--yes", "--json"]);
    assert.equal(f.code, 0);
    assert.deepEqual(readJson(sb.files.vscode).servers, { keep: { command: "x" } });
    const again = run(sb, ["uninstall", "--yes", "--json"]);
    for (const c of again.json().clients) assert.equal(c.outcome, "not-registered", c.id);
  });

  test("another copy of bulc-mcp (npx) is updated by setup but kept by uninstall unless --force", () => {
    const sb = sandbox(["cursor"]);
    const npx = { mcpServers: { bulc: { command: "npx", args: ["-y", "github:Meteor-Simulation/bulc-mcp"], env: { BULC_BRIDGE_URL: "http://127.0.0.1:8790" } } } };
    fs.writeFileSync(sb.files.cursor, JSON.stringify(npx, null, 2));
    const u = run(sb, ["uninstall", "--yes", "--json"]);
    assert.equal(outcomes(u.json()).cursor, "kept");
    const s = run(sb, ["setup", "--yes", "--json"]);
    assert.equal(outcomes(s.json()).cursor, "updated");
    assert.deepEqual(readJson(sb.files.cursor).mcpServers.bulc, {
      command: process.execPath,
      args: [SERVER_REAL],
      env: { BULC_BRIDGE_URL: "http://127.0.0.1:8790", BULC_MCP_PROFILE: "compact" },
    }, "the user's own env key is kept");
  });

  test("profiles: --profile full drops the profile key, --profile compact adds it, other env keys stay", () => {
    const sb = sandbox(["claude-desktop", "cursor"]);
    assert.equal(run(sb, ["setup", "--profile", "full", "--yes"]).code, 0);
    assert.deepEqual(readJson(sb.files.cursor).mcpServers.bulc.env, undefined);
    const c = readJson(sb.files["claude-desktop"]);
    c.mcpServers.bulc.env = { BULC_MCP_HINTS: "0" };
    fs.writeFileSync(sb.files["claude-desktop"], JSON.stringify(c, null, 2));
    const r = run(sb, ["setup", "--profile", "compact", "--yes", "--json"]);
    assert.equal(outcomes(r.json())["claude-desktop"], "updated");
    assert.deepEqual(readJson(sb.files["claude-desktop"]).mcpServers.bulc.env, { BULC_MCP_HINTS: "0", BULC_MCP_PROFILE: "compact" });
    assert.deepEqual(readJson(sb.files.cursor).mcpServers.bulc.env, { BULC_MCP_PROFILE: "compact" });
  });

  test("an unparsable file is never overwritten (partial success)", () => {
    const sb = sandbox(["gemini-cli", "cursor"]);
    const broken = '{\n  "mcpServers": {\n    "x": { "command": "y" \n';
    fs.writeFileSync(sb.files["gemini-cli"], broken);
    const r = run(sb, ["setup", "--yes", "--json"]);
    assert.equal(r.code, 2);
    const j = r.json();
    assert.equal(outcomes(j)["gemini-cli"], "failed");
    assert.match(j.clients.find((c) => c.id === "gemini-cli").message, /JSON syntax error.*left untouched/s);
    assert.equal(outcomes(j).cursor, "registered");
    assert.equal(fs.readFileSync(sb.files["gemini-cli"], "utf8"), broken);
    assert.ok(!fs.existsSync(sb.files["gemini-cli"] + ".bulc-mcp-backup"));
    const u = run(sb, ["uninstall", "--yes"]);
    assert.equal(u.code, 2);
    assert.equal(fs.readFileSync(sb.files["gemini-cli"], "utf8"), broken);
    // only failures → exit 1
    const only = run(sb, ["setup", "--clients", "gemini-cli", "--yes"]);
    assert.equal(only.code, 1);
    assert.match(only.out, /\[!!\] Gemini CLI/);
  });

  test("--dry-run shows the exact change and writes nothing; detection creates nothing", () => {
    const sb = sandbox(ALL);
    fs.writeFileSync(sb.files.cursor, fs.readFileSync(path.join(FIX, "cursor-mcp.jsonc")));
    const before = tree(sb.dir);
    const r = run(sb, ["setup", "--dry-run", "--json"]);
    assert.equal(r.code, 0);
    assert.deepEqual(tree(sb.dir), before);
    const cursor = r.json().clients.find((c) => c.id === "cursor");
    assert.equal(cursor.outcome, "registered");
    assert.equal(cursor.files[0].before, null);
    assert.equal(cursor.files[0].after.command, process.execPath);
    assert.ok(cursor.files[0].diff.added.some((l) => l.includes('"bulc": {')));
    const text = run(sb, ["setup", "--dry-run"]);
    assert.match(text.out, /dry run — nothing is written/);
    assert.match(text.out, /\+ \s*"bulc": \{/);
    assert.deepEqual(tree(sb.dir), before);

    const empty = sandbox([]);
    const e0 = tree(empty.dir);
    const n = run(empty, ["setup", "--yes", "--json"]);
    assert.equal(n.code, 1, "nothing found → failure");
    for (const c of n.json().clients) assert.equal(c.outcome, "not-found");
    assert.deepEqual(tree(empty.dir), e0);
    assert.match(run(empty, ["setup", "--yes"]).out, /No supported AI app was found/);
  });

  test("secrets in existing entries are masked in dry-run output", () => {
    const sb = sandbox(["cursor"]);
    fs.writeFileSync(sb.files.cursor, JSON.stringify({ mcpServers: { bulc: { command: "npx", args: ["-y", "github:Meteor-Simulation/bulc-mcp"], env: { BULC_BRIDGE_TOKEN: "abcdefghijklmnopqrstuvwxyz" } } } }, null, 2));
    const r = run(sb, ["setup", "--dry-run", "--json"]);
    assert.doesNotMatch(r.out, /abcdefghijklmnop/);
    assert.match(r.out, /BULC_BRIDGE_TOKEN/);
    assert.doesNotMatch(run(sb, ["setup", "--dry-run"]).out, /abcdefghijklmnop/);
  });

  test("--report writes a self-contained bilingual result page", () => {
    const sb = sandbox(["claude-desktop", "chatgpt"]);
    const file = path.join(sb.dir, "out", "setup-result.html");
    const r = run(sb, ["setup", "--yes", "--report", file]);
    assert.equal(r.code, 0, r.out + r.err);
    const html = fs.readFileSync(file, "utf8");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /BUL:C MCP 연결 결과/);
    assert.match(html, /In English/);
    assert.match(html, /Claude Desktop/);
    assert.match(html, /Settings › MCP servers/);
    assert.match(html, /BULC 데스크톱 앱을 실행해 두세요/);
    assert.match(html, /chatgpt\.com/);
    assert.doesNotMatch(html, /<script|<link|src="http/i, "no scripts or network resources");
    assert.doesNotMatch(html, /--force/, "no name-conflict help without a conflict");

    // a stale entry of another program uses the name → the page gives the exact command lines to resolve it
    const c = readJson(sb.files["claude-desktop"]);
    c.mcpServers.bulc = { command: "node", args: ["old-tool/index.js"] };
    fs.writeFileSync(sb.files["claude-desktop"], JSON.stringify(c, null, 2));
    assert.equal(run(sb, ["setup", "--yes", "--report", file]).code, 2);
    const conflict = fs.readFileSync(file, "utf8");
    assert.match(conflict, /이름이 겹쳐 건너뛴 앱이 있습니다/);
    assert.ok(conflict.includes(` setup --clients claude-desktop --force</code>`), "replace command");
    assert.ok(conflict.includes(` setup --clients claude-desktop --name bulc-mcp</code>`), "side-by-side command");
    assert.ok(conflict.includes(SERVER_REAL.replace(/&/g, "&amp;")), "the command uses this server's path");
  });

  test("Claude Code: the claude CLI is used when given (a fake here), with a file fallback when it fails", () => {
    const sb = sandbox(["claude-code"]);
    const log = path.join(sb.dir, "claude.log");
    const env = { BULC_MCP_SETUP_CLAUDE_CLI: path.join(FIX, "fake-claude.mjs"), FAKE_CLAUDE_LOG: log };
    const r = run(sb, ["setup", "--clients", "claude-code", "--yes", "--json"], env);
    assert.equal(r.code, 0, r.out + r.err);
    const f = r.json().clients[0].files[0];
    assert.equal(f.via, "cli");
    const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls, [["mcp", "add", "--scope", "user", "bulc", "--", process.execPath, SERVER_REAL]]);
    assert.equal(readJson(sb.files["claude-code"]).mcpServers.bulc.command, process.execPath);
    // unchanged → the CLI is not called again
    assert.equal(run(sb, ["setup", "--clients", "claude-code", "--yes", "--json"], env).json().clients[0].outcome, "unchanged");
    assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
    // a different profile → remove + add with -e
    run(sb, ["setup", "--clients", "claude-code", "--profile", "compact", "--yes"], env);
    const more = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(1);
    assert.deepEqual(more[0], ["mcp", "remove", "--scope", "user", "bulc"]);
    assert.deepEqual(more[1].slice(0, 8), ["mcp", "add", "--scope", "user", "bulc", "-e", "BULC_MCP_PROFILE=compact", "--"]);
    // the CLI fails → the file is edited directly
    const u = run(sb, ["uninstall", "--yes", "--json"], { ...env, FAKE_CLAUDE_FAIL: "1" });
    assert.equal(u.code, 0, u.out + u.err);
    const uf = u.json().clients.find((c) => c.id === "claude-code").files[0];
    assert.equal(uf.action, "remove");
    assert.match(uf.message, /claude CLI/);
    assert.equal(readJson(sb.files["claude-code"]).mcpServers?.bulc, undefined);
    const s = run(sb, ["setup", "--clients", "claude-code", "--yes", "--json"], { ...env, FAKE_CLAUDE_FAIL: "1" });
    assert.equal(s.code, 0);
    assert.match(s.json().clients[0].files[0].message, /claude CLI failed/);
    assert.equal(readJson(sb.files["claude-code"]).mcpServers.bulc.command, process.execPath);
  });

  test("usage errors explain themselves and exit 1", () => {
    const sb = sandbox([]);
    const cases = [
      [["setup", "--clients", "notepad"], /unknown client: notepad/],
      [["setup", "--name", "bad_name"], /letters, digits and hyphens/],
      [["setup", "--clients", "chatgpt-web"], /remote \(HTTPS\) MCP servers/],
      [["setup", "--profile", "huge"], /auto, full or compact/],
      [["setup", "--bogus"], /unknown option: --bogus/],
      [["doctor", "--force"], /does not apply to 'doctor'/],
      [["import-pack"], /needs one folder or file path/],
      [["import-pack", "a", "b"], /needs one folder or file path/],
      [["uninstall", "extra"], /unexpected argument: extra/],
    ];
    for (const [args, re] of cases) {
      const r = run(sb, args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.err, re);
    }
    const partial = spawnSync(process.execPath, [SERVER, "setup", "--dry-run"], { encoding: "utf8", env: { ...process.env, BULC_MCP_SETUP_HOME: "", BULC_MCP_SETUP_APPDATA: sb.appdata } });
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /BULC_MCP_SETUP_HOME/);
  });

  test("--help and --version", () => {
    const sb = sandbox([]);
    const v = run(sb, ["--version"]);
    assert.equal(v.code, 0);
    assert.equal(v.out.trim(), JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
    const h = run(sb, ["--help"]);
    assert.equal(h.code, 0);
    for (const s of ["setup", "uninstall", "doctor", "import-pack", "--dry-run", "--only-detected", "claude-desktop", "antigravity"]) assert.ok(h.out.includes(s), s);
  });
});

describe("doctor and import-pack", () => {
  test("doctor --json: self-test over stdio, app state, client registration", () => {
    const sb = sandbox(["cursor", "claude-desktop"]);
    run(sb, ["setup", "--clients", "cursor", "--yes"]);
    const r = run(sb, ["doctor", "--json"]);
    assert.equal(r.code, 0, r.out + r.err);
    const d = r.json();
    assert.equal(d.selfTest.ok, true, d.selfTest.error);
    assert.ok(d.selfTest.tools > 200, `tools: ${d.selfTest.tools}`);
    assert.match(d.selfTest.connectionStatus, /BULC/);
    assert.equal(d.app.state, "not_running");
    assert.equal(d.node.ok, true);
    const state = Object.fromEntries(d.clients.map((c) => [c.id, c.files.map((f) => f.state)]));
    assert.deepEqual(state.cursor, ["this-server"]);
    assert.deepEqual(state["claude-desktop"], ["absent"]);
    const text = run(sb, ["doctor"]);
    assert.match(text.out, /self-test: initialize \+ tools\/list/);
  });

  test("import-pack: a missing path fails clearly; a pack folder is imported into the user pack folder", () => {
    const sb = sandbox([]);
    const ontoDir = path.join(sb.dir, "onto");
    const env = { BULC_MCP_ONTOLOGY_DIR: ontoDir };
    const miss = run(sb, ["import-pack", path.join(sb.dir, "nope")], env);
    assert.equal(miss.code, 1);
    assert.match(miss.out, /not found/);
    const r = run(sb, ["import-pack", path.join(FIX, "demo-pack"), "--json"], env);
    assert.equal(r.code, 0, r.out + r.err);
    const j = r.json();
    assert.equal(j.ok, true);
    assert.equal(j.result.id, "demo-setup");
    assert.ok(fs.existsSync(path.join(ontoDir, "demo-setup")));
    const again = run(sb, ["import-pack", path.join(FIX, "demo-pack")], env);
    assert.equal(again.code, 1, "no overwrite without --overwrite");
    assert.equal(run(sb, ["import-pack", path.join(FIX, "demo-pack"), "--overwrite"], env).code, 0);
  });
});
