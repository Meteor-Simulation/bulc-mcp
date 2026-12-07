// Build the Windows installer: dist/installer/BULC-MCP-Setup-<version>.exe
//
//   npm run build:installer                    (= node installer/build.mjs)
//   node installer/build.mjs --skip-build      reuse build/ (after your own `npm run build`)
//   node installer/build.mjs --stage-only      stop after staging + smoke test (no Inno Setup needed)
//
// Steps: (1) npm run build  (2) bundle build/server.js and its imports into one ESM file with esbuild, copy the data files
// in the layout src/paths.ts expects  (3) fetch the official Node.js runtime from nodejs.org (pinned version, SHA-256
// checked against the pinned value and the published SHASUMS256.txt, cached under dist/cache)  (4) smoke-test a copy of
// the staged tree with the staged node.exe  (5) make installer/bulc-mcp.ico from icon.png if missing  (6) run ISCC.
// Nothing outside dist/ is written except installer/bulc-mcp.ico (once). Nothing is sent anywhere except the two
// nodejs.org downloads.
import { spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import * as esbuild from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "dist");
const STAGE = path.join(DIST, "stage");
const CACHE = path.join(DIST, "cache");
const WORK = path.join(DIST, "installer-build");
const OUT = path.join(DIST, "installer");

// Node.js runtime bundled with the installer: the current 22.x LTS ("Jod") at the time of the release.
const NODE_VERSION = "22.23.5";
const NODE_ZIP = `node-v${NODE_VERSION}-win-x64.zip`;
const NODE_ZIP_SHA256 = "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3";
const NODE_DIST = `https://nodejs.org/dist/v${NODE_VERSION}/`;

const args = new Set(process.argv.slice(2));
for (const a of args) if (!["--skip-build", "--stage-only", "--no-smoke"].includes(a)) fail(`unknown option ${a} (use --skip-build, --stage-only, --no-smoke)`);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const VERSION = pkg.version;

function log(msg) {
  console.log(`[build:installer] ${msg}`);
}
function fail(msg) {
  console.error(`[build:installer] FAILED: ${msg}`);
  process.exit(1);
}
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8", windowsHide: true, ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  return r;
}

function copyFile(rel, destRel = rel) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) fail(`missing ${rel} — run npm run build first`);
  const dest = path.join(STAGE, "app", destRel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(rel) {
  const SKIP = new Set(["node_modules", "__pycache__", ".DS_Store", "Thumbs.db", "dist"]);
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.name.endsWith(".pyc")) continue;
      const s = path.join(from, e.name);
      const d = path.join(to, e.name);
      if (e.isDirectory()) walk(s, d);
      else fs.copyFileSync(s, d);
    }
  };
  walk(path.join(ROOT, rel), path.join(STAGE, "app", rel));
}

/** Text file with CRLF line endings (and optionally a UTF-8 BOM) — for cmd.exe and Inno Setup. */
function writeCrlf(src, dest, bom) {
  let t = fs.readFileSync(src, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  if (bom) t = "\uFEFF" + t;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, t, "utf8");
}

// ── (1) build ───────────────────────────────────────────────────────────────────────────────────────────

if (process.platform !== "win32" && !args.has("--stage-only")) fail("the installer can only be built on Windows (or use --stage-only)");
if (args.has("--skip-build")) log("1/6 npm run build — skipped (--skip-build)");
else {
  log("1/6 npm run build");
  const r = spawnSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit", shell: true });
  if (r.status !== 0) fail("npm run build failed — fix the errors above, then run again");
}
for (const f of ["build/server.js", "build/knowledge.json", "build/tools-snapshot.json"]) if (!fs.existsSync(path.join(ROOT, f))) fail(`missing ${f}`);

// ── (2) bundle + data ───────────────────────────────────────────────────────────────────────────────────

log("2/6 bundle build/server.js with esbuild and stage the data files");
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(path.join(STAGE, "app", "build"), { recursive: true });
const bundleFile = path.join(STAGE, "app", "build", "server.js");
const bundle = await esbuild.build({
  entryPoints: [path.join(ROOT, "build", "server.js")],
  outfile: bundleFile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // CommonJS dependencies call require() for Node built-ins; give the ES module a real require.
  banner: { js: 'import { createRequire as __bulcCreateRequire } from "node:module";\nconst require = __bulcCreateRequire(import.meta.url);' },
  // jsonc-parser's "main" is a UMD build whose internal require() calls esbuild cannot follow — use its ES module build
  alias: { "jsonc-parser": path.join(ROOT, "node_modules", "jsonc-parser", "lib", "esm", "main.js") },
  legalComments: "eof",
  metafile: true,
  logLevel: "warning",
});
if (bundle.errors.length) fail("esbuild reported errors");
{
  // esbuild keeps the entry's "#!/usr/bin/env node"; it must be the very first line or Node rejects the file
  let js = fs.readFileSync(bundleFile, "utf8");
  const bang = /^#!.*\r?\n/m.exec(js);
  if (bang && bang.index !== 0) js = bang[0] + js.slice(0, bang.index) + js.slice(bang.index + bang[0].length);
  fs.writeFileSync(bundleFile, js);
}
const external = Object.values(bundle.metafile.outputs)[0].imports.filter((i) => i.external && !i.path.startsWith("node:") && !builtinModules.includes(i.path));
if (external.length) fail(`the bundle still imports ${external.map((i) => i.path).join(", ")} at run time`);

// third-party licences of everything bundled
{
  const pkgs = new Map();
  for (const input of Object.keys(bundle.metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replace(/\\/g, "/"));
    if (m) pkgs.set(m[1], true);
  }
  const PERMISSIVE = /^(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|0BSD|BlueOak-1\.0\.0|\(MIT OR [^)]+\))$/;
  let text = `Third-party software bundled in app/build/server.js of BULC MCP ${VERSION}\n` + "=".repeat(78) + "\n";
  for (const dir of [...pkgs.keys()].sort()) {
    const abs = path.join(ROOT, dir);
    const p = JSON.parse(fs.readFileSync(path.join(abs, "package.json"), "utf8"));
    const lic = typeof p.license === "string" ? p.license : (p.license?.type ?? "UNKNOWN");
    if (!PERMISSIVE.test(lic)) fail(`bundled package ${p.name} has licence ${lic} — not on the permissive list`);
    const file = fs.readdirSync(abs).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
    text += `\n${p.name} ${p.version} — ${lic}${p.homepage ? ` — ${p.homepage}` : ""}\n` + "-".repeat(78) + "\n";
    text += file ? fs.readFileSync(path.join(abs, file), "utf8").trim() + "\n" : `(${lic}; the package ships no licence file)\n`;
  }
  fs.writeFileSync(path.join(STAGE, "app", "THIRD_PARTY_LICENSES.txt"), text);
  log(`   bundled ${Object.keys(bundle.metafile.inputs).length} modules from ${pkgs.size} packages (${(fs.statSync(bundleFile).size / 1024 / 1024).toFixed(1)} MB)`);
}

copyFile("build/knowledge.json");
copyFile("build/tools-snapshot.json");
copyFile("package.json");
for (const f of ["LICENSE", "NOTICE.md", "PRIVACY_POLICY.md", "README.md"]) copyFile(f);
for (const d of ["knowledge", "prompts", "examples"]) copyDir(d);
if (!fs.existsSync(path.join(HERE, "guide", "index.html"))) fail("missing installer/guide/index.html");
fs.mkdirSync(path.join(STAGE, "guide"), { recursive: true });
fs.copyFileSync(path.join(HERE, "guide", "index.html"), path.join(STAGE, "guide", "index.html"));
for (const f of ["doctor.cmd", "reconnect.cmd"]) writeCrlf(path.join(HERE, "scripts", f), path.join(STAGE, f), false);

// ── (3) Node.js runtime ─────────────────────────────────────────────────────────────────────────────────

async function download(url, dest) {
  log(`   downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) fail(`download failed: HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest + ".part", buf);
  fs.renameSync(dest + ".part", dest);
  return buf;
}

/** Read named entries of a (non-zip64) zip archive. */
function unzip(buf, names) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) fail("not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) fail("zip64 archives are not supported");
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) fail("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!names.includes(name)) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) fail(`corrupt zip entry ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : fail(`unsupported zip method ${method}`);
    if (data.length !== usize) fail(`size mismatch in ${name}`);
    if (typeof zlib.crc32 === "function" && zlib.crc32(data) >>> 0 !== crc) fail(`CRC mismatch in ${name}`);
    out.set(name, data);
  }
  for (const n of names) if (!out.has(n)) fail(`${n} not found in the Node.js archive`);
  return out;
}

log(`3/6 Node.js ${NODE_VERSION} runtime (win-x64) from nodejs.org`);
{
  const dir = path.join(CACHE, `node-v${NODE_VERSION}`);
  const zipFile = path.join(dir, NODE_ZIP);
  const sumsFile = path.join(dir, "SHASUMS256.txt");
  const sums = fs.existsSync(sumsFile) ? fs.readFileSync(sumsFile, "utf8") : (await download(NODE_DIST + "SHASUMS256.txt", sumsFile)).toString("utf8");
  const published = new Map(sums.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((x) => x.length === 2).map(([h, f]) => [f, h]));
  if (published.get(NODE_ZIP) !== NODE_ZIP_SHA256) fail(`SHASUMS256.txt lists ${published.get(NODE_ZIP) ?? "nothing"} for ${NODE_ZIP}, expected the pinned ${NODE_ZIP_SHA256}`);
  let zip = fs.existsSync(zipFile) ? fs.readFileSync(zipFile) : null;
  if (!zip || sha256(zip) !== NODE_ZIP_SHA256) zip = await download(NODE_DIST + NODE_ZIP, zipFile);
  const got = sha256(zip);
  if (got !== NODE_ZIP_SHA256) {
    fs.rmSync(zipFile, { force: true });
    fail(`SHA-256 of ${NODE_ZIP} is ${got}, expected ${NODE_ZIP_SHA256} (published in SHASUMS256.txt) — download discarded`);
  }
  log(`   ${NODE_ZIP} SHA-256 ${got} — matches SHASUMS256.txt`);
  const base = `node-v${NODE_VERSION}-win-x64/`;
  const files = unzip(zip, [base + "node.exe", base + "LICENSE"]);
  const exe = files.get(base + "node.exe");
  const exeSum = published.get("win-x64/node.exe");
  if (exeSum && sha256(exe) !== exeSum) fail("node.exe in the archive does not match win-x64/node.exe in SHASUMS256.txt");
  fs.mkdirSync(path.join(STAGE, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(STAGE, "runtime", "node.exe"), exe);
  fs.writeFileSync(path.join(STAGE, "runtime", "LICENSE"), files.get(base + "LICENSE"));
}

// ── (4) icon ────────────────────────────────────────────────────────────────────────────────────────────

const ICON = path.join(HERE, "bulc-mcp.ico");
if (!fs.existsSync(ICON)) {
  log("4/6 make installer/bulc-mcp.ico from icon.png");
  fs.mkdirSync(WORK, { recursive: true });
  const sizes = [256, 64, 48, 32, 16];
  const ps1 = path.join(WORK, "resize-icon.ps1");
  fs.writeFileSync(
    ps1,
    [
      "param([string]$Source, [string]$OutDir)",
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Drawing",
      "$img = [System.Drawing.Image]::FromFile($Source)",
      `foreach ($s in @(${sizes.join(",")})) {`,
      "  $bmp = New-Object System.Drawing.Bitmap $s, $s",
      "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
      "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
      "  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
      "  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
      "  $g.DrawImage($img, 0, 0, $s, $s)",
      "  $bmp.Save((Join-Path $OutDir \"icon-$s.png\"), [System.Drawing.Imaging.ImageFormat]::Png)",
      "  $g.Dispose(); $bmp.Dispose()",
      "}",
      "$img.Dispose()",
    ].join("\r\n"),
  );
  const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Source", path.join(ROOT, "icon.png"), "-OutDir", WORK]);
  const pngs = r.status === 0 ? sizes.map((s) => fs.readFileSync(path.join(WORK, `icon-${s}.png`))) : null;
  if (!pngs) log(`   PowerShell resize failed (${(r.stderr || "").trim().split(/\r?\n/)[0]}); using icon.png as a single entry`);
  const images = pngs ?? [fs.readFileSync(path.join(ROOT, "icon.png"))];
  const dims = pngs ? sizes : [256];
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach((img, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(dims[i] >= 256 ? 0 : dims[i], e);
    head.writeUInt8(dims[i] >= 256 ? 0 : dims[i], e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(img.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += img.length;
  });
  fs.writeFileSync(ICON, Buffer.concat([head, ...images]));
} else log("4/6 installer/bulc-mcp.ico exists");
fs.copyFileSync(ICON, path.join(STAGE, "bulc-mcp.ico"));

// ── (5) smoke test of a copy of the staged tree ─────────────────────────────────────────────────────────

async function smoke() {
  log("5/6 smoke test with the staged node.exe (copy outside the repository, so nothing resolves from node_modules)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bulc-mcp-smoke-"));
  // fail() exits the process, which skips `finally` — remove the copy on exit as well
  const cleanup = () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.error(`[build:installer] could not remove the smoke-test folder ${tmp}: ${err.message}`);
    }
  };
  process.once("exit", cleanup);
  try {
    const app = path.join(tmp, "bulc-mcp");
    fs.cpSync(STAGE, app, { recursive: true });
    const node = path.join(app, "runtime", "node.exe");
    const server = path.join(app, "app", "build", "server.js");
    const home = path.join(tmp, "home");
    for (const d of [".cursor", ".codex", path.join("AppData", "Roaming", "Claude")]) fs.mkdirSync(path.join(home, d), { recursive: true });
    const env = { ...process.env };
    for (const k of ["NODE_PATH", "NODE_OPTIONS", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete env[k];
    Object.assign(env, {
      BULC_MCP_SETUP_HOME: home,
      BULC_MCP_SETUP_APPDATA: path.join(home, "AppData", "Roaming"),
      BULC_MCP_SETUP_LOCALAPPDATA: path.join(home, "AppData", "Local"),
      BULC_MCP_ONTOLOGY_DIR: path.join(tmp, "ontology"),
      BULC_BRIDGE_URL: "http://127.0.0.1:1",
      BULC_BRIDGE_DISCOVERY_FILE: "0",
      BULC_MCP_WATCH_MS: "0",
    });
    const exec = (argv) => run(node, argv, { cwd: tmp, env, timeout: 180_000 });
    const v = exec(["--version"]);
    if (v.stdout.trim() !== `v${NODE_VERSION}`) fail(`staged node.exe --version: ${v.stdout || v.stderr}`);
    const sv = exec([server, "--version"]);
    if (sv.stdout.trim() !== VERSION) fail(`server --version: ${sv.stdout}${sv.stderr}`);
    const doc = exec([server, "doctor", "--json"]);
    let d;
    try {
      d = JSON.parse(doc.stdout);
    } catch {
      fail(`doctor --json did not print JSON (exit ${doc.status}): ${doc.stdout.slice(0, 400)} ${doc.stderr.slice(0, 400)}`);
    }
    if (doc.status !== 0 || !d.selfTest.ok) fail(`doctor self-test failed: ${d.selfTest.error}`);
    log(`   node ${v.stdout.trim()} · server ${sv.stdout.trim()} · doctor self-test OK: ${d.selfTest.tools} tools (ontology ${d.selfTest.ontologyTools}) in ${d.selfTest.ms} ms`);
    const st = exec([server, "setup", "--yes", "--json"]);
    const sj = JSON.parse(st.stdout);
    const reg = sj.clients.filter((c) => c.outcome === "registered").map((c) => c.id);
    if (st.status !== 0 || !["claude-desktop", "chatgpt", "cursor"].every((c) => reg.includes(c))) fail(`setup in the smoke home: exit ${st.status}, registered ${reg.join(",")}`);
    const un = exec([server, "uninstall", "--yes", "--json"]);
    if (un.status !== 0) fail(`uninstall in the smoke home: exit ${un.status}`);
    log(`   setup/uninstall in a temp home: registered ${reg.join(", ")}; removed again`);
    // MCP round trip from a client, the way an AI app starts the server
    const transport = new StdioClientTransport({ command: node, args: [server], env, cwd: tmp, stderr: "pipe" });
    const client = new Client({ name: "bulc-mcp-installer-smoke", version: "1.0.0" });
    await client.connect(transport);
    const info = client.getServerVersion();
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["bulc_connection_status", "bulc_knowledge_search", "bulc_plan_check"]) if (!names.includes(n)) fail(`tools/list lacks ${n}`);
    const status = await client.callTool({ name: "bulc_connection_status", arguments: {} });
    const packs = names.includes("bulc_onto_packs") ? await client.callTool({ name: "bulc_onto_packs", arguments: {} }) : null;
    await client.close();
    const first = (r) => (r?.content ?? []).find((c) => c.type === "text")?.text.split(/\r?\n/)[0] ?? "";
    log(`   MCP initialize → ${info?.name} ${info?.version}; tools/list → ${tools.length} tools (${names.filter((n) => n.startsWith("bulc_onto_")).length} bulc_onto_*)`);
    log(`   bulc_connection_status → ${first(status)}`);
    if (packs) log(`   bulc_onto_packs → ${first(packs)}`);
    return { tools: tools.length };
  } finally {
    process.removeListener("exit", cleanup);
    cleanup();
  }
}
if (args.has("--no-smoke")) log("5/6 smoke test — skipped (--no-smoke)");
else await smoke();

if (args.has("--stage-only")) {
  log(`staged in ${STAGE} (--stage-only: no installer built)`);
  process.exit(0);
}

// ── (6) Inno Setup ──────────────────────────────────────────────────────────────────────────────────────

function findIscc() {
  const candidates = [];
  if (process.env.ISCC) candidates.push(process.env.ISCC);
  for (const key of [
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1",
  ]) {
    const r = spawnSync("reg.exe", ["query", key, "/v", "InstallLocation"], { encoding: "utf8", windowsHide: true });
    const m = /InstallLocation\s+REG_SZ\s+(.+)/.exec(r.stdout ?? "");
    if (m) candidates.push(path.join(m[1].trim(), "ISCC.exe"));
  }
  for (const base of [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")])
    if (base) candidates.push(path.join(base, "Inno Setup 6", "ISCC.exe"));
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

log("6/6 compile the installer with Inno Setup 6");
const iscc = findIscc();
if (!iscc) fail("Inno Setup 6 (ISCC.exe) not found — install it from https://jrsoftware.org/isinfo.php or set ISCC=<path to ISCC.exe>");
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const iss = path.join(WORK, "bulc-mcp.iss");
const licenceKo = path.join(WORK, "license.ko.txt");
const licenceEn = path.join(WORK, "license.en.txt");
writeCrlf(path.join(HERE, "bulc-mcp.iss"), iss, true);
writeCrlf(path.join(HERE, "license.ko.txt"), licenceKo, true);
writeCrlf(path.join(HERE, "license.en.txt"), licenceEn, true);
const target = path.join(OUT, `BULC-MCP-Setup-${VERSION}.exe`);
fs.rmSync(target, { force: true });
const r = spawnSync(iscc, ["/Qp", `/DAppVersion=${VERSION}`, `/DStageDir=${STAGE}`, `/DLicenseKo=${licenceKo}`, `/DLicenseEn=${licenceEn}`, `/DIconFile=${ICON}`, `/O${OUT}`, iss], {
  cwd: WORK,
  stdio: "inherit",
  windowsHide: true,
});
if (r.status !== 0 || !fs.existsSync(target)) fail(`ISCC exited with ${r.status}`);
const exe = fs.readFileSync(target);
const sum = sha256(exe);
fs.writeFileSync(`${target}.sha256`, `${sum}  ${path.basename(target)}\n`);
log(`done: ${target}`);
log(`   ${(exe.length / 1024 / 1024).toFixed(1)} MB · SHA-256 ${sum}`);
