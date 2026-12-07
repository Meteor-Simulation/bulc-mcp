// Validation of the built-in domain ontology packs (knowledge/packs/<id>/) with the server's own loader.
// Prints node and relation counts per class and per source status, the findings by kind, and every error.
//
//   node scripts/lint-packs.mjs        → exit 1 on any validation error or a word that must not be published
//
// Needs the compiled loader: run `npm run build` first. Modules that are still being written are fine — the
// packs are read as they are now, and read once more if a file changes while they are being checked.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// BULC_MCP_LINT_PACKS_DIR: another folder of packs (the tests lint synthetic packs this way)
const PACKS = process.env.BULC_MCP_LINT_PACKS_DIR ? path.resolve(process.env.BULC_MCP_LINT_PACKS_DIR) : path.join(ROOT, "knowledge", "packs");
const BUILD = path.join(ROOT, "build");
const STORE_JS = path.join(BUILD, "ontology", "store.js");

if (!fs.existsSync(STORE_JS)) {
  console.log(`PROBLEM: ${path.relative(ROOT, STORE_JS)} is missing — run \`npm run build\` first, then lint again.`);
  process.exit(1);
}
const { OntologyStore } = await import(pathToFileURL(STORE_JS).href);
// pack text (titles, file names, messages) is printed on one line, like the tools print it
const { oneLine } = await import(pathToFileURL(path.join(BUILD, "ontology", "text.js")).href);

// Names from a private reference project that must never be published. Kept encoded so that this file does not
// itself contain them; matched case-insensitively in every text file of the pack folders, src/, prompts/, installer/
// and test/ (see SCAN_DIRS).
const BLOCKED = Buffer.from("RmlyZWJ1c3RlcnztjIzsnbTslrTrsoTsiqTthLB8SkVUQlVTVEVSfOygnO2KuOuyhOyKpO2EsHxHdW1pfOq1rOuvuA==", "base64")
  .toString("utf8")
  .split("|");
const BLOCKED_RE = new RegExp(BLOCKED.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

const readJson = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
async function knownRefs() {
  const snap = readJson(path.join(BUILD, "tools-snapshot.json"));
  const know = readJson(path.join(BUILD, "knowledge.json"));
  const localJs = path.join(BUILD, "local-tools", "index.js");
  const local = fs.existsSync(localJs) ? (await import(pathToFileURL(localJs).href)).LOCAL_TOOLS.map((t) => t.def.name) : [];
  return {
    tools: snap ? [...snap.tools.map((t) => t.name), ...local] : null,
    rules: know ? know.rules.map((r) => r.id) : null,
  };
}

/** Folders never scanned: installed packages and generated output. */
const SKIP_DIRS = new Set(["node_modules", "build", "dist", ".git"]);

function filesUnder(dir, skip = new Set()) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skip.has(e.name)) out.push(...filesUnder(p, skip));
    } else if (e.isFile()) out.push(p);
  }
  return out.sort();
}
const stamp = () =>
  filesUnder(PACKS)
    .map((f) => {
      const st = fs.statSync(f);
      return `${f}:${st.size}:${st.mtimeMs}`;
    })
    .join("\n");

const problems = [];
const P = (m) => problems.push(m);

if (!fs.existsSync(PACKS)) {
  console.log(`PROBLEM: ${path.relative(ROOT, PACKS)} does not exist — the built-in packs live in knowledge/packs/<id>/.`);
  process.exit(1);
}

const refs = await knownRefs();
let store;
let graph;
for (let attempt = 0; attempt < 2; attempt++) {
  const before = stamp();
  store = OntologyStore.open({ builtinDir: PACKS, builtinOnly: true, refs });
  graph = store.graph();
  if (stamp() === before) break;
  if (attempt === 0) console.log("note: pack files changed while they were read — reading them once more");
}

const summaries = store.summaries();
if (!summaries.length) P(`no pack folder in ${path.relative(ROOT, PACKS)} — a pack is a folder with a 00_meta.yaml (module: meta)`);

const count = (items) => {
  const m = {};
  for (const k of items) m[k] = (m[k] ?? 0) + 1;
  return m;
};
const fmt = (m) =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${oneLine(k)} ${n}`)
    .join(" · ") || "-";
const where = (i) => oneLine(`${i.pack}/${i.file ?? "?"}${i.line ? `:${i.line}` : ""}${i.id ? ` ${i.id}` : ""}`);

for (const s of summaries) {
  const state = graph.pack(s.id);
  const nodes = state.nodeIds.map((id) => graph.nodes.get(id)).filter(Boolean);
  const edgesByClass = count(state.edges.map((e) => graph.nodes.get(e.s)?.class ?? "?"));
  console.log(`pack ${s.id} v${oneLine(s.version ?? "-")} — ${oneLine(s.title)}: ${s.nodes} nodes · ${s.edges} relations · errors ${s.errors} · warnings ${s.warnings}`);
  console.log(`  modules   ${state.raw.modules.map((m) => `${oneLine(m.file)} (${m.nodes})`).join(", ") || "-"}`);
  const classes = Object.keys(s.classes).sort((a, b) => s.classes[b] - s.classes[a] || a.localeCompare(b));
  const w = Math.max(8, ...classes.map((c) => c.length));
  console.log(`  ${"class".padEnd(w)}  nodes  relations`);
  for (const c of classes) console.log(`  ${oneLine(c).padEnd(w)}  ${String(s.classes[c]).padStart(5)}  ${String(edgesByClass[c] ?? 0).padStart(9)}`);
  console.log(`  source status  ${fmt(s.source_status)}`);
  console.log(`  relations      ${fmt(count(state.edges.map((e) => e.p)))}`);
  const rules = nodes.filter((n) => n.class === "DesignRule");
  if (rules.length) console.log(`  rule checks    ${fmt(count(rules.map((n) => oneLine(n.props.check ?? "manual"))))}`);
  const warnings = state.issues.filter((i) => i.level === "warning");
  if (warnings.length) {
    console.log(`  warnings       ${fmt(count(warnings.map((i) => i.code)))}`);
    for (const i of warnings.slice(0, 15)) console.log(`    warn [${i.code}] ${where(i)}: ${oneLine(i.message)}`);
    if (s.warnings > 15) console.log(`    … +${s.warnings - Math.min(15, warnings.length)} warnings`);
  }
  const errors = state.issues.filter((x) => x.level === "error");
  for (const i of errors) P(`[${i.code}] ${where(i)}: ${oneLine(i.message)}`);
  // a pack with more findings than are listed: the rest is counted (s.errors), not lost
  if (s.errors > errors.length) P(`${s.errors - errors.length} more errors of pack ${s.id} not listed — fix the ones above and lint again`);
}

// words that must not be published, in every text file of the pack folders and of the source, prompt, installer and
// test folders (a file with a NUL byte in its first 8 KB, or larger than MAX_SCAN_BYTES, is not text)
const SCAN_DIRS = [PACKS, path.join(ROOT, "src"), path.join(ROOT, "prompts"), path.join(ROOT, "installer"), path.join(ROOT, "test")];
const MAX_SCAN_BYTES = 20 * 1024 * 1024; // engineering safeguard: no text file of the repository is near this size
let scanned = 0;
for (const f of SCAN_DIRS.flatMap((d) => filesUnder(d, SKIP_DIRS))) {
  if (fs.statSync(f).size > MAX_SCAN_BYTES) continue;
  const buf = fs.readFileSync(f);
  if (buf.subarray(0, 8192).includes(0)) continue;
  scanned++;
  const lines = buf.toString("utf8").split(/\r?\n/);
  lines.forEach((line, n) => {
    if (BLOCKED_RE.test(line)) P(`${path.relative(ROOT, f)}:${n + 1}: a name from a private reference project — remove it; the repository must stay generic`);
  });
}

for (const p of problems) console.log("PROBLEM:", p);
const total = summaries.reduce((a, s) => ({ nodes: a.nodes + s.nodes, edges: a.edges + s.edges, warnings: a.warnings + s.warnings }), { nodes: 0, edges: 0, warnings: 0 });
console.log(`lint-packs: packs=${summaries.length} nodes=${total.nodes} relations=${total.edges} warnings=${total.warnings} files-scanned=${scanned} problems=${problems.length}`);
process.exit(problems.length ? 1 : 0);
