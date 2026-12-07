// A stand-in for the Claude Code CLI used by test/setup.test.mjs (never the real one).
//
//   fake-claude.mjs mcp add --scope user <name> [-e K=V …] -- <command> <args…>
//   fake-claude.mjs mcp remove --scope user <name>
//
// Edits <BULC_MCP_SETUP_HOME>/.claude.json like the real CLI does, appends its argv to FAKE_CLAUDE_LOG, and fails with
// exit code 1 when FAKE_CLAUDE_FAIL=1.
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
// `node --test` runs every .mjs under test/ — without arguments this file has nothing to do
if (!argv.length) process.exit(0);
// only ever a sandbox home: refuse to run against a real profile
if (!process.env.BULC_MCP_SETUP_HOME) {
  console.error("fake-claude: BULC_MCP_SETUP_HOME is not set");
  process.exit(5);
}
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(argv) + "\n");
if (process.env.FAKE_CLAUDE_FAIL === "1") {
  console.error("Error: simulated failure of the claude CLI");
  process.exit(1);
}
const file = path.join(process.env.BULC_MCP_SETUP_HOME, ".claude.json");
const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8") || "{}") : {};
cfg.mcpServers ??= {};
const [group, verb, ...rest] = argv;
if (group !== "mcp") process.exit(2);
const scope = rest.indexOf("--scope");
if (scope < 0 || rest[scope + 1] !== "user") process.exit(3);
rest.splice(scope, 2);
if (verb === "add") {
  const dash = rest.indexOf("--");
  const head = rest.slice(0, dash);
  const [command, ...args] = rest.slice(dash + 1);
  const name = head[0];
  const env = {};
  for (let i = 1; i < head.length; i++) if (head[i] === "-e") {
    const [k, ...v] = head[++i].split("=");
    env[k] = v.join("=");
  }
  cfg.mcpServers[name] = { type: "stdio", command, args, env };
  console.log(`Added stdio MCP server ${name} to user config`);
} else if (verb === "remove") {
  const name = rest[0];
  if (!cfg.mcpServers[name]) {
    console.error(`No user-scoped MCP server found with name: ${name}`);
    process.exit(1);
  }
  delete cfg.mcpServers[name];
  console.log(`Removed MCP server ${name}`);
} else process.exit(4);
fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
