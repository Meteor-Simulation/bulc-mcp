// Domain ontology packs: loader, layering, validation, queries, layout checker, writer, import and exports.
// Runs against build/ (npm run build first) with the synthetic packs in test/fixtures/packs — never the real profile.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const mod = (p) => import(pathToFileURL(path.join(ROOT, "build", "ontology", p)).href);
const { OntologyStore } = await mod("store.js");
const { layoutFromArgs, layoutFromFiles, rectDist } = await mod("layout.js");
const { OntologyError } = await mod("types.js");
const { userOntologyDir } = await mod("paths.js");

const FIX = path.join(ROOT, "test", "fixtures", "packs");
const BUILTIN = path.join(FIX, "builtin");
const REFS = { tools: ["spr_run_calc"], rules: ["SPR-004"] };

const made = [];
process.once("exit", () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag = "bulc-onto-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  made.push(d);
  return d;
};
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) copyDir(path.join(src, e.name), path.join(dst, e.name));
    else fs.copyFileSync(path.join(src, e.name), path.join(dst, e.name));
  }
}
/** A store over the demo pack and a temp user dir holding copies of the given fixture user packs. */
function store(userPacks = [], opts = {}) {
  const userDir = tmp();
  for (const [group, name] of userPacks) copyDir(path.join(FIX, group, name), path.join(userDir, name));
  return { s: OntologyStore.open({ builtinDir: BUILTIN, userDir, refs: REFS, ...opts }), userDir };
}
const issuesOf = (s, pack) => s.graph().pack(pack).issues;
const codes = (issues, level) => issues.filter((i) => !level || i.level === level).map((i) => i.code);

describe("loading and layering", () => {
  test("built-in pack loads with no errors", () => {
    const { s } = store();
    const [p] = s.summaries();
    assert.equal(p.id, "demo");
    assert.equal(p.builtin, true);
    assert.equal(p.errors, 0, JSON.stringify(issuesOf(s, "demo")));
    assert.equal(p.nodes, 7 + 11 + 6);
    assert.equal(p.classes.DesignRule, 11);
    assert.equal(p.source_status.verified > 0, true);
  });

  test("user pack overlays a base node: scalars replace, props shallow-merge, aliases and relations union", () => {
    const { s } = store([["user", "acme"]]);
    const g = s.graph();
    assert.deepEqual(g.packs.map((p) => p.raw.id), ["demo", "acme"]);
    assert.equal(issuesOf(s, "acme").filter((i) => i.level === "error").length, 0, JSON.stringify(issuesOf(s, "acme")));
    const n = g.nodes.get("RULE:COV-2P0");
    assert.deepEqual(n.packs, ["demo", "acme"]);
    assert.equal(n.label, "수평거리 2.0 m", "label kept from the base");
    assert.deepEqual(n.props.params, { limit_m: 1.8, grid_m: 0.5 }, "props.params replaced by the overlay");
    assert.equal(n.props.statement.startsWith("모든 지점에서"), true, "other props kept");
    assert.equal(n.source.status, "company-material", "source replaced by the overlay");
    assert.deepEqual(n.aliases, ["커버리지"]);
    const rels = g.out.get("RULE:COV-2P0").map((e) => `${e.p} ${e.o} ${e.pack}`).sort();
    assert.deepEqual(rels, ["applies_to SPACE:Car-Park demo", "based_on CL:DEMO-5-1 demo", "based_on TREP:R-001 acme"]);
    assert.ok(codes(issuesOf(s, "acme"), "warning").includes("overlay"));
    // the user pack adds a class and a relation to the vocabulary
    assert.equal(g.vocab.classes.TestReport.prefix, "TREP");
    assert.ok("verifies" in g.vocab.relations);
  });

  test("a pack folder may keep its modules in src/", () => {
    const { s, userDir } = store();
    const dir = path.join(userDir, "nested");
    copyDir(path.join(FIX, "user", "acme"), path.join(dir, "src"));
    const p = s.summaries().find((x) => x.id === "nested");
    assert.equal(p.nodes, 4);
    assert.ok(codes(issuesOf(s, "nested"), "warning").includes("meta_id"), "meta.id acme differs from the folder name");
  });

  test("reloads when a file changes and ignores reserved folders", () => {
    const { s, userDir } = store([["user", "acme"]]);
    assert.equal(s.graph().nodes.has("PHEN:Later"), false);
    fs.appendFileSync(
      path.join(userDir, "acme", "10_nodes.yaml"),
      '\n  - id: PHEN:Later\n    class: Phenomenon\n    label: "나중에 추가"\n    summary: "손으로 추가한 노드."\n    source: {title: "t", status: draft}\n',
    );
    assert.equal(s.graph().nodes.has("PHEN:Later"), true);
    copyDir(path.join(FIX, "user", "acme"), path.join(userDir, "_dist"));
    assert.equal(s.summaries().length, 2);
  });

  test("the user dir follows BULC_MCP_ONTOLOGY_DIR, else the config dir of the platform", () => {
    assert.equal(userOntologyDir({ BULC_MCP_ONTOLOGY_DIR: path.join(os.tmpdir(), "x") }), path.resolve(os.tmpdir(), "x"));
    assert.equal(userOntologyDir({ APPDATA: path.join("C:", "cfg") }, "win32"), path.join("C:", "cfg", "BULC-MCP", "ontology"));
    assert.equal(userOntologyDir({ XDG_CONFIG_HOME: "/xdg" }, "linux"), path.join("/xdg", "BULC-MCP", "ontology"));
    assert.equal(userOntologyDir({}, "darwin"), path.join(os.homedir(), "Library", "Application Support", "BULC-MCP", "ontology"));
  });
});

describe("validation", () => {
  const { s } = store([["broken", "bad"]]);
  const issues = issuesOf(s, "bad");
  const errorsFor = (id) => issues.filter((i) => i.level === "error" && i.id === id).map((i) => i.code);
  const warningsFor = (id) => issues.filter((i) => i.level === "warning" && i.id === id).map((i) => i.code);

  test("every error kind is reported", () => {
    assert.ok(errorsFor("PHEN:Dup").includes("duplicate_id"));
    assert.ok(errorsFor("rule-lower").includes("bad_id"));
    assert.ok(errorsFor("GIZ:One").includes("unknown_class"));
    assert.ok(errorsFor("CL:Wrong-Prefix").includes("prefix_mismatch"));
    assert.ok(errorsFor("PHEN:Bad-Rel").includes("unknown_relation"));
    assert.ok(errorsFor("PHEN:No-Label").includes("missing_label"));
    assert.ok(errorsFor("PHEN:Bad-Status").includes("bad_status"));
    assert.ok(errorsFor("RULE:No-Statement").includes("rule_statement"));
    assert.ok(errorsFor("RULE:Bad-Severity").includes("rule_severity"));
    assert.ok(errorsFor("RULE:Bad-Check").includes("rule_check"));
    assert.ok(errorsFor("CL:DEMO-5-1").includes("overlay_class"));
    const y = issues.find((i) => i.code === "yaml");
    assert.ok(y && y.file === "30_yaml.yaml" && y.level === "error", JSON.stringify(y));
  });

  test("every warning kind is reported", () => {
    assert.ok(warningsFor("PHEN:Dangling").includes("dangling"));
    assert.ok(warningsFor("PHEN:No-Summary").includes("missing_summary"));
    assert.ok(warningsFor("PHEN:No-Source").includes("missing_source"));
    assert.ok(warningsFor("PHEN:Skip-Effect").includes("overlay"));
    assert.ok(warningsFor("RULE:Tools").includes("unknown_tool"));
    assert.ok(warningsFor("RULE:Tools").includes("unknown_bulc_rule"));
    assert.ok(warningsFor("RULE:No-Params").includes("rule_params"));
  });

  test("errors carry file and line; the base pack is unaffected", () => {
    const dup = issues.find((i) => i.code === "duplicate_id");
    assert.equal(dup.file, "10_errors.yaml");
    assert.ok(dup.line > 1);
    assert.equal(issuesOf(s, "demo").filter((i) => i.level === "error").length, 0);
    assert.equal(s.graph().nodes.get("CL:DEMO-5-1").class, "Clause", "a class-changing overlay is not applied");
  });

  test("file, shape and vocabulary findings", () => {
    const { s: s2, userDir } = store();
    const dir = path.join(userDir, "odd");
    fs.mkdirSync(dir);
    const put = (name, lines) => fs.writeFileSync(path.join(dir, name), lines.join("\n") + "\n");
    put("00_meta.yaml", [
      "module: meta",
      'meta: {id: odd, title: "odd"}',
      "classes:",
      '  Gadget: {prefix: RULE, label: "x"}', // prefix already belongs to DesignRule
      '  Clause: {prefix: CLX, label: "x"}', // Clause is CL in the base pack
      '  lowerName: {prefix: LOW, label: "x"}', // class names are UpperCamelCase
      "relations:",
      '  cites: {label: "인용", inverse: cited_elsewhere}', // differs from cited_by → warning
      "nodes:",
      '  - {id: "PHEN:In-Meta"}',
    ]);
    put("10_shapes.yaml", [
      "module: shapes",
      "extra: 1",
      "nodes:",
      '  - "just a string"',
      '  - {label: "no id"}',
      "  - id: PHEN:Shapes",
      "    class: Phenomenon",
      '    label: "모양"',
      '    summary: "s"',
      '    source: "a string"',
      "    props: [1, 2]",
      "    colour: red",
      "    rel: {type: causes}",
      "  - id: PHEN:Bad-Items",
      "    class: Phenomenon",
      '    label: "항목"',
      '    summary: "s"',
      "    source: {title: t, status: draft}",
      "    rel:",
      "      - [causes]",
      "      - [causes, not-an-id]",
      "      - [causes, PHEN:Bad-Items]",
      "  - id: RULE:Params-List",
      "    class: DesignRule",
      '    label: "목록 params"',
      '    summary: "s"',
      "    props: {statement: s, severity: info, check: coverage, params: [1]}",
      "    source: {title: t, status: draft}",
    ]);
    put("20_empty.yaml", ["# only a comment"]);
    put("21_list.yaml", ["- a", "- b"]);
    put("22_nodes_map.yaml", ["module: x", "nodes: {a: 1}"]);
    put("23_nomodule.yaml", ["nodes: []"]);
    put("24_meta2.yaml", ["module: meta", "meta: {id: odd}"]);
    const iss = issuesOf(s2, "odd");
    const has = (level, code, pred = () => true) => assert.ok(iss.some((i) => i.level === level && i.code === code && pred(i)), `${level} ${code}: ${JSON.stringify(iss.map((i) => [i.level, i.code, i.file, i.id]))}`);
    has("error", "vocab", (i) => /prefix RULE already belongs to class DesignRule/.test(i.message));
    has("error", "vocab", (i) => /class Clause has prefix CLX here but CL/.test(i.message));
    has("error", "vocab", (i) => /UpperCamelCase/.test(i.message));
    has("warning", "vocab", (i) => /inverse 'cited_elsewhere'/.test(i.message));
    has("warning", "meta_nodes");
    has("warning", "unknown_key", (i) => i.file === "10_shapes.yaml" && !i.id && /extra/.test(i.message));
    has("error", "bad_node");
    has("error", "missing_id");
    has("error", "bad_source", (i) => i.id === "PHEN:Shapes");
    has("error", "bad_props", (i) => i.id === "PHEN:Shapes");
    has("warning", "unknown_key", (i) => i.id === "PHEN:Shapes" && /colour/.test(i.message));
    has("error", "bad_rel", (i) => i.id === "PHEN:Shapes");
    has("error", "bad_rel", (i) => i.id === "PHEN:Bad-Items" && /rel\[0\]/.test(i.message));
    has("error", "bad_target", (i) => i.id === "PHEN:Bad-Items");
    has("warning", "self_loop", (i) => i.id === "PHEN:Bad-Items");
    has("error", "rule_params", (i) => i.id === "RULE:Params-List");
    has("warning", "empty_file", (i) => i.file === "20_empty.yaml");
    has("error", "bad_file", (i) => i.file === "21_list.yaml");
    has("error", "bad_file", (i) => i.file === "22_nodes_map.yaml");
    has("warning", "no_module", (i) => i.file === "23_nomodule.yaml");
    has("error", "meta", (i) => i.file === "24_meta2.yaml" && /second meta/.test(i.message));
    assert.equal(s2.graph().vocab.relations.cites.inverse, "cited_by", "the earlier inverse is kept");
  });

  test("a pack without a meta file is an error", () => {
    const { s: s2, userDir } = store();
    fs.mkdirSync(path.join(userDir, "nometa"));
    fs.writeFileSync(path.join(userDir, "nometa", "10_x.yaml"), "module: x\nnodes: []\n");
    assert.ok(codes(issuesOf(s2, "nometa"), "error").includes("meta"));
  });
});

describe("queries", () => {
  const { s } = store([["user", "acme"]]);

  test("search in Korean and English, AND with OR fallback, filters", () => {
    let r = s.search("스키핑");
    assert.equal(r.hits[0].id, "PHEN:Skip-Effect");
    assert.equal(r.mode, "and");
    r = s.search("skipping");
    assert.equal(r.hits[0].id, "PHEN:Skip-Effect", "English label");
    r = s.search("헤드 건너뜀");
    assert.equal(r.hits[0].id, "PHEN:Skip-Effect", "alias");
    r = s.search("스키핑 zzzz");
    assert.equal(r.mode, "or");
    assert.ok(r.hits.some((h) => h.id === "PHEN:Skip-Effect"));
    r = s.search("헤드", { cls: "RULE" });
    assert.ok(r.hits.length && r.hits.every((h) => h.class === "DesignRule"));
    r = s.search("헤드", { cls: "DesignRule", status: "verify-recommended" });
    assert.ok(r.hits.length && r.hits.every((h) => h.status === "verify-recommended"));
    r = s.search("밸브", { pack: "acme" });
    assert.deepEqual(r.hits.map((h) => h.id).sort(), ["PROD:Acme-Valve", "RULE:ACME-ZONE", "TREP:R-001"].filter((id) => r.hits.some((h) => h.id === id)).sort());
    assert.throws(() => s.search("x", { cls: "Nope" }), OntologyError);
  });

  test("describe by id, case-insensitive id and label", () => {
    const d = s.describe("스키핑 현상");
    assert.equal(d.id, "PHEN:Skip-Effect");
    assert.equal(s.describe("phen:skip-effect").id, "PHEN:Skip-Effect");
    assert.equal(d.status, "verify-recommended");
    assert.match(d.status_text, /재확인/);
    const inc = Object.fromEntries(d.in.map((g) => [g.p, g.items.map((i) => i.id).sort()]));
    assert.deepEqual(inc.mitigates, ["PROD:Acme-Valve", "RULE:SKIP-2P0"]);
    assert.deepEqual(d.out.find((g) => g.p === "cites").items.map((i) => i.id), ["PAPER:Demo-2020"]);
    assert.throws(() => s.describe("no such thing"), /no node/);
  });

  test("neighbors by depth and relation", () => {
    const r1 = s.neighbors("CL:DEMO-5-1", 1);
    assert.deepEqual(r1.items.map((i) => `${i.dir} ${i.p} ${i.id}`).sort(), ["in based_on RULE:ATT-30", "in based_on RULE:COV-2P0", "out part_of REG:DEMO-CODE"]);
    const r2 = s.neighbors("CL:DEMO-5-1", 2, ["based_on", "applies_to"]);
    assert.ok(r2.items.some((i) => i.depth === 2 && i.id === "SPACE:Car-Park" && i.p === "applies_to"));
    assert.ok(!r2.items.some((i) => i.p === "part_of"));
    assert.throws(() => s.neighbors("CL:DEMO-5-1", 1, ["nope"]), /unknown relation/);
  });

  test("shortest path in both directions", () => {
    const r = s.path("CL:DEMO-5-2", "SPACE:Car-Park");
    assert.deepEqual(
      r.hops.map((h) => `${h.from}>${h.p}/${h.dir}>${h.to}`),
      ["CL:DEMO-5-2>based_on/in>RULE:CLR-50", "RULE:CLR-50>applies_to/out>COND:Column-Near", "COND:Column-Near>located_in/out>SPACE:Car-Park"],
    );
    assert.equal(s.path("PROD:Acme-Valve", "PROD:Acme-Valve").hops.length, 0);
    assert.equal(s.path("PAPER:Demo-2020", "COND:Water-Supply").hops.length, 0, "no connection");
  });

  test("rules_for walks the space hierarchy up (located_in, part_of, is_a) and down", () => {
    const r = s.rulesFor(["SPACE:Charging-Area"]);
    assert.deepEqual(r.scope_up, ["SPACE:Car-Park"]);
    assert.deepEqual(r.scope_down, ["COND:Duct-Over"]);
    const ids = r.rules.map((x) => x.id);
    for (const id of ["RULE:QR-ZONE", "RULE:SIM-CHECK", "RULE:DET-NOTE", "RULE:ACME-ZONE", "RULE:COV-2P0", "RULE:SKIP-2P0", "RULE:ATT-30", "RULE:SYS-WET", "RULE:DUCT-1P0", "RULE:OBS-3X"]) assert.ok(ids.includes(id), id);
    assert.ok(!ids.includes("RULE:CLR-50") && !ids.includes("RULE:FLOW-80"));
    // error → warning → info, then own scope before parent before child, then id
    const sev = r.rules.map((x) => x.severity);
    assert.deepEqual(sev, [...sev].sort((a, b) => ["error", "warning", "info"].indexOf(a) - ["error", "warning", "info"].indexOf(b)));
    assert.deepEqual(ids.slice(0, 2), ["RULE:QR-ZONE", "RULE:SIM-CHECK"]);
    const cov = r.rules.find((x) => x.id === "RULE:COV-2P0");
    assert.equal(cov.scope, "parent");
    assert.deepEqual(cov.via, ["SPACE:Car-Park"]);
    assert.deepEqual(cov.params, { limit_m: 1.8, grid_m: 0.5 });
    assert.deepEqual(cov.basis.map((b) => b.id), ["CL:DEMO-5-1", "TREP:R-001"]);
    assert.equal(cov.basis[0].status, "verified");
    assert.deepEqual(cov.bulc_tools, ["spr_run_calc"]);
    const bay = s.rulesFor(["SPACE:Small-Bay"]);
    assert.deepEqual(bay.scope_up, ["SPACE:Car-Park"], "is_a counts as a parent");
    assert.ok(bay.rules.some((x) => x.id === "RULE:SYS-WET"));
  });

  test("stats per pack", () => {
    const st = s.graph().stats("acme");
    assert.equal(st.nodes, 4);
    assert.equal(st.classes.DesignRule, 2);
    assert.equal(st.source_status["company-material"], 4);
  });
});

describe("writing user packs", () => {
  test("create a pack, add nodes (default draft), module files, refusal on errors", () => {
    const { s, userDir } = store();
    const c = s.createPack({ id: "t1", title: "시험 팩" });
    assert.equal(c.path, path.join(userDir, "t1"));
    const meta = fs.readFileSync(path.join(userDir, "t1", "00_meta.yaml"), "utf8");
    assert.match(meta, /module: meta/);
    assert.match(meta, /requires: \[demo\]/);
    assert.throws(() => s.createPack({ id: "t1", title: "again" }), /already exists/);
    assert.throws(() => s.createPack({ id: "Bad Id", title: "x" }), /pack id/);
    assert.throws(() => s.createPack({ id: "demo", title: "x" }), /already exists/);

    const r = s.upsertNode("t1", { id: "PHEN:New-One", label: "새 현상", summary: "요약입니다." });
    assert.equal(r.created, true);
    assert.equal(r.file, "90_added.yaml");
    assert.equal(r.node.class, "Phenomenon", "class from the id prefix");
    assert.equal(r.node.status, "draft");
    const r2 = s.upsertNode("t1", { id: "RULE:T1-RULE", class: "DesignRule", label: "새 규칙", summary: "s", props: { statement: "한 문장.", severity: "warning", check: null, params: {} }, rel: [["applies_to", "SPACE:Car-Park"], ["based_on", "CL:NOT-YET"]] }, "rules");
    assert.equal(r2.file, "30_rules.yaml");
    assert.deepEqual(r2.warnings.map((w) => w.code), ["dangling"]);
    assert.ok(s.rulesFor(["SPACE:Car-Park"]).rules.some((x) => x.id === "RULE:T1-RULE"));
    const before = fs.readFileSync(path.join(userDir, "t1", "30_rules.yaml"), "utf8");
    assert.throws(() => s.upsertNode("t1", { id: "RULE:T1-BAD", class: "DesignRule", label: "x", props: { severity: "fatal" } }), (e) => e instanceof OntologyError && e.issues.some((i) => i.code === "rule_severity") && e.issues.some((i) => i.code === "rule_statement"));
    assert.throws(() => s.upsertNode("t1", { id: "XX:Nope", label: "x" }), /prefix XX belongs to no known class/);
    assert.equal(fs.readFileSync(path.join(userDir, "t1", "30_rules.yaml"), "utf8"), before, "nothing written on refusal");
    assert.throws(() => s.upsertNode("demo", { id: "PHEN:X", label: "x" }), /read-only/);
    assert.throws(() => s.upsertNode("nope", { id: "PHEN:X", label: "x" }), /no pack/);
  });

  test("upsert edits in place: comments and order survive, props merge, relations are added", () => {
    const { s, userDir } = store([["user", "acme"]]);
    const file = path.join(userDir, "acme", "10_nodes.yaml");
    s.upsertNode("acme", { id: "PROD:Acme-Valve", summary: "바뀐 요약입니다.", props: { size_mm: 100 }, rel: [["constrains", "COMP:Closed-Head"]] });
    s.upsertNode("acme", { id: "PROD:Acme-Valve", props: { rating_MPa: 1.2 } });
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /^# 10_nodes\.yaml — Acme nodes \(synthetic\)\. This comment must survive/m);
    assert.match(text, /# overlay of a base rule: a stricter in-house limit/);
    assert.match(text, /# product name/);
    const order = ["id: RULE:COV-2P0", "id: PROD:Acme-Valve", "id: TREP:R-001", "id: RULE:ACME-ZONE"].map((k) => text.indexOf(k));
    assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), `node order kept: ${order}`);
    assert.match(text, /label: "에이크미 구역 밸브" +# product name/, "inline comment stays on its line");
    const d = s.describe("PROD:Acme-Valve");
    assert.equal(d.summary, "바뀐 요약입니다.");
    assert.deepEqual(d.props, { size_mm: 100, rating_MPa: 1.2 });
    assert.deepEqual(d.out.map((g) => g.p).sort(), ["constrains", "mitigates"]);
  });

  test("overlay through upsert and link; link adds a stub for nodes of other packs", () => {
    const { s, userDir } = store();
    s.createPack({ id: "t2", title: "t2" });
    const o = s.upsertNode("t2", { id: "RULE:COV-2P0", props: { params: { limit_m: 1.5, grid_m: 0.5 } } });
    assert.deepEqual(o.node.packs, ["demo", "t2"]);
    assert.equal(o.node.label, "수평거리 2.0 m");
    const l = s.link("t2", "CL:DEMO-5-2", "cites", "PAPER:Demo-2020", "가상 인용");
    assert.equal(l.added, true);
    assert.equal(l.overlay_stub, true);
    const stub = fs.readFileSync(path.join(userDir, "t2", "90_added.yaml"), "utf8");
    assert.match(stub, /id: CL:DEMO-5-2\n\s+class: Clause/);
    assert.equal(s.link("t2", "CL:DEMO-5-2", "cites", "PAPER:Demo-2020").added, false, "idempotent");
    const dl = s.link("t2", "CL:DEMO-5-2", "cites", "PAPER:Later");
    assert.deepEqual(dl.warnings.map((w) => w.code).sort(), ["dangling", "overlay"], "the overlay warning of the stub is reported too");
    assert.throws(() => s.link("t2", "CL:DEMO-5-2", "loves", "PAPER:Demo-2020"), /unknown relation/);
    assert.ok(s.describe("CL:DEMO-5-2").out.some((g) => g.p === "cites" && g.items.some((i) => i.id === "PAPER:Demo-2020" && i.note === "가상 인용")));
  });

  test("remove a relation and a node; dangling relations are reported", () => {
    const { s } = store([["user", "acme"]]);
    const rr = s.removeRelation("acme", "PROD:Acme-Valve", "mitigates", "PHEN:Skip-Effect");
    assert.equal(rr.removed, 1);
    assert.ok(!s.describe("PROD:Acme-Valve").out.some((g) => g.p === "mitigates"));
    assert.throws(() => s.removeRelation("acme", "RULE:COV-2P0", "applies_to", "SPACE:Car-Park"), /stated by pack 'demo' \(built-in/);
    const rn = s.removeNode("acme", "PROD:Acme-Valve");
    assert.deepEqual(rn.dangling.map((e) => `${e.s} ${e.p}`).sort(), ["RULE:ACME-ZONE based_on", "TREP:R-001 verifies"]);
    const ro = s.removeNode("acme", "RULE:COV-2P0");
    assert.deepEqual(ro.still_defined_by, ["demo"], "removing an overlay keeps the base node");
    assert.deepEqual(s.graph().nodes.get("RULE:COV-2P0").props.params, { limit_m: 2.0, grid_m: 0.5 });
    assert.throws(() => s.removeNode("acme", "PHEN:Skip-Effect"), /not defined in pack 'acme'/);
  });

  test("record a design case with BULC evidence and a criterion", () => {
    const { s, userDir } = store();
    s.createPack({ id: "cases", title: "설계 사례" });
    const check = s.checkLayout(layoutFromArgs({ rules: ["RULE:COV-2P0", "RULE:SKIP-2P0"], area: { xb: [0, 4, 0, 3] }, heads: [{ id: "A", x: 1, y: 1.5 }, { id: "B", x: 3, y: 1.5 }] }));
    assert.throws(
      () => s.recordCase("cases", { case: { label: "1안" }, simulation: { label: "해석 1", results: { t_act_s: 61 } } }),
      /assumptions are required/,
    );
    const r = s.recordCase("cases", {
      case: { label: "1안 배치", label_en: "Layout option 1", space: "SPACE:Car-Park", conditions: ["COND:Column-Near"] },
      simulation: { label: "작동 해석 1", tool: "sim_start", results: { t_act_s: 61 }, assumptions: ["가상 화원 1 MW", "주위 20 °C"], project_file: "D:/work/demo.bulc" },
      checks: check,
      criterion: "첫 헤드 작동 90 s 이내",
    });
    assert.equal(r.case, "CASE:Layout-option-1");
    assert.equal(r.simulation, "SIM:Layout-option-1");
    const d = s.describe(r.case);
    assert.equal(d.status, "draft");
    const out = Object.fromEntries(d.out.map((g) => [g.p, g.items.map((i) => i.id).sort()]));
    assert.deepEqual(out.located_in, ["COND:Column-Near", "SPACE:Car-Park"]);
    assert.deepEqual(out.derived_from, ["RULE:COV-2P0", "RULE:SKIP-2P0"]);
    assert.deepEqual(out.evidenced_by, ["SIM:Layout-option-1"]);
    assert.deepEqual(out.judged_by, ["CRIT:Layout-option-1"]);
    assert.equal(d.props.check_verdict, "PASS");
    assert.equal(d.props.checks.length, 2);
    const sim = s.describe("SIM:Layout-option-1");
    assert.equal(sim.status, "simulation");
    assert.ok(sim.out.some((g) => g.p === "produced_by" && g.items[0].id === "PROD:BULC"));
    assert.equal(s.describe("CRIT:Layout-option-1").status, "project-criterion");
    assert.ok(fs.existsSync(path.join(userDir, "cases", "60_cases.yaml")));
    const second = s.recordCase("cases", { case: { label: "2안", label_en: "Layout option 1", supersedes: "CASE:Layout-option-1" } });
    assert.equal(second.case, "CASE:Layout-option-1-2");
  });
});

describe("import and export", () => {
  test("import a pack folder; refuse to overwrite unless asked; replace with overwrite", () => {
    const { s, userDir } = store();
    const r = s.importPack(path.join(FIX, "user", "acme"));
    assert.equal(r.id, "acme");
    assert.equal(r.nodes, 4);
    assert.equal(r.replaced, false);
    assert.equal(r.warning_counts.overlay, 1);
    assert.ok(fs.existsSync(path.join(userDir, "acme", "10_nodes.yaml")));
    assert.throws(() => s.importPack(path.join(FIX, "user", "acme")), /already exists/);
    const again = s.importPack(path.join(FIX, "user", "acme"), { overwrite: true });
    assert.equal(again.replaced, true);
    const other = s.importPack(path.join(FIX, "user", "acme"), { id: "acme-copy" });
    assert.match(fs.readFileSync(path.join(userDir, "acme-copy", "00_meta.yaml"), "utf8"), /id: acme-copy/);
    assert.equal(other.nodes, 4);
    assert.ok(!fs.readdirSync(userDir).some((n) => n.startsWith(".import") || n.startsWith(".replaced")), "no temp folders left");
  });

  test("a pack with errors is refused and nothing is written", () => {
    const { s, userDir } = store();
    assert.throws(() => s.importPack(path.join(FIX, "broken", "bad")), (e) => e instanceof OntologyError && e.issues.length > 5 && /nothing was imported/.test(e.message));
    assert.deepEqual(fs.existsSync(userDir) ? fs.readdirSync(userDir) : [], []);
    assert.throws(() => s.importPack(path.join(os.tmpdir(), "no-such-folder-xyz")), /does not exist/);
    assert.throws(() => s.importPack(path.join(FIX, "builtin", "demo"), { id: "demo" }), /built-in/);
  });

  test("import a folder with src/, a single module and an exported JSON (round trip)", () => {
    const { s, userDir } = store();
    const wrap = tmp("bulc-onto-src-");
    copyDir(path.join(FIX, "user", "acme"), path.join(wrap, "acme-src", "src"));
    const a = s.importPack(path.join(wrap, "acme-src", "src"), { id: "wrapped" });
    assert.equal(a.nodes, 4);
    const m = s.importPack(path.join(FIX, "builtin", "demo", "31_spaces.yaml"), { id: "spaces-only" });
    assert.ok(m.files.includes("00_meta.yaml") && m.files.includes("31_spaces.yaml"));
    assert.equal(m.warning_counts.overlay, 6, "every node overlays the demo pack");
    assert.throws(() => s.importPack(path.join(FIX, "builtin", "demo", "00_meta.yaml"), { id: "x" }), /meta/);
    const b = s.build("wrapped");
    const j = s.importPack(b.paths.json, { id: "from-json" });
    assert.equal(j.nodes, 4);
    const exported = JSON.parse(fs.readFileSync(b.paths.json, "utf8"));
    const edgeKeys = (edges) => edges.map((e) => `${e.s} ${e.p} ${e.o}`).sort();
    assert.equal(exported.edges.length, 5);
    assert.deepEqual(edgeKeys(s.graph().pack("from-json").edges), edgeKeys(exported.edges), "same relations after the round trip");
    const meta = fs.readFileSync(path.join(userDir, "from-json", "00_meta.yaml"), "utf8");
    assert.match(meta, /TestReport:/, "the pack's own class travels with it");
    assert.doesNotMatch(meta, /DesignRule:/, "built-in classes are not copied");
  });

  test("build writes dist/: JSON, Turtle (parses), graph.json, stats.json and an offline graph.html", () => {
    const { s, userDir } = store([["user", "acme"]]);
    const r = s.build("acme");
    assert.equal(r.ok, true);
    assert.equal(r.paths.dir, path.join(userDir, "acme", "dist"));
    const exp = JSON.parse(fs.readFileSync(r.paths.json, "utf8"));
    assert.deepEqual(Object.keys(exp).sort(), ["classes", "edges", "meta", "nodes", "own_vocabulary", "relations", "source_status"]);
    assert.equal(exp.nodes.length, 4);
    assert.equal(exp.nodes.find((n) => n.id === "RULE:COV-2P0").overlay, true);
    const gj = JSON.parse(fs.readFileSync(r.paths.graph, "utf8"));
    assert.ok(gj.nodes.some((n) => n.id === "PHEN:Skip-Effect" && n.external), "base nodes the pack links to come along");
    assert.ok(!gj.nodes.some((n) => n.id === "CL:DEMO-5-1"), "edges stated only by the base pack stay out");
    assert.ok(gj.nodes.every((n) => typeof n.degree === "number" && n.group));
    const st = JSON.parse(fs.readFileSync(r.paths.stats, "utf8"));
    assert.equal(st.nodes, 4);
    assert.equal(st.errors, 0);
    const ttl = fs.readFileSync(r.paths.ttl, "utf8");
    checkTurtle(ttl);
    assert.match(ttl, /@prefix acme: <urn:example:acme#> \./);
    assert.match(ttl, /demo:RULE_COV-2P0 a demo:DesignRule/);
    const html = fs.readFileSync(r.paths.html, "utf8");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.ok(html.includes("PROD:Acme-Valve") && html.includes('id="data"'));
    for (const re of [/\b(?:src|href)\s*=\s*["']?https?:/i, /url\(\s*["']?https?:/i, /@import/i, /\bfetch\(/, /XMLHttpRequest/, /<link\b/i])
      assert.ok(!re.test(html), `graph.html must not load network resources (${re})`);
    assert.equal((html.match(/<\/script>/g) ?? []).length, 2, "embedded data cannot close its script element");
  });

  test("Turtle: ids that differ only by '.' and '_' stay apart; control characters are escaped", () => {
    const { s } = store();
    s.createPack({ id: "ttl", title: "ttl" });
    const C = (n) => String.fromCharCode(n);
    s.upsertNode("ttl", { id: "PHEN:Dot.Name", label: "점", summary: `줄1${C(1)}줄2${C(10)}줄3${C(0x2028)}끝` });
    s.upsertNode("ttl", { id: "PHEN:Dot_Name", label: "밑줄" });
    const r = s.build("ttl");
    const ttl = fs.readFileSync(r.paths.ttl, "utf8");
    checkTurtle(ttl);
    assert.match(ttl, /:PHEN_Dot%2EName a /);
    assert.match(ttl, /:PHEN_Dot_Name a /);
    for (const n of [0, 1, 8, 11, 12, 14, 31, 0x2028]) assert.ok(!ttl.includes(C(n)), `no raw control character ${n} in the Turtle file`);
    const BS = C(92);
    assert.ok(ttl.includes(`${BS}u0001`) && ttl.includes(`${BS}u2028`) && ttl.includes(`${BS}n`));
  });

  test("build reports errors and writes nothing; built-in exports go to the user folder", () => {
    const { s, userDir } = store([["broken", "bad"]]);
    const r = s.build("bad");
    assert.equal(r.ok, false);
    assert.equal(r.paths, null);
    assert.ok(!fs.existsSync(path.join(userDir, "bad", "dist")));
    const b = s.build("demo");
    assert.equal(b.paths.dir, path.join(userDir, "_dist", "demo"));
    assert.equal(s.build("demo", { export: false }).paths, null);
  });

  test("built-in only stores (lint) skip the user folder", () => {
    const { s } = store([["user", "acme"]], { builtinOnly: true });
    assert.deepEqual(s.summaries().map((p) => p.id), ["demo"]);
  });
});

/** A small Turtle reader for the subset the exporter writes: @prefix, IRIs, prefixed names, literals, a ; , . */
function checkTurtle(text) {
  const tokens = [];
  const re = /\s+|#[^\n]*|(@prefix)|(<[^<>"{}|^`\\\s]*>)|("(?:[^"\\\n\r]|\\[tbnrf"'\\]|\\u[0-9A-Fa-f]{4}|\\U[0-9A-Fa-f]{8})*")|(@[a-zA-Z]+(?:-[a-zA-Z0-9]+)*)|(\^\^)|([A-Za-z][A-Za-z0-9_-]*:(?:(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})(?:(?:[A-Za-z0-9_.-]|%[0-9A-Fa-f]{2})*(?:[A-Za-z0-9_-]|%[0-9A-Fa-f]{2}))?)?)|(\ba\b)|([.;,])/y;
  let i = 0;
  while (i < text.length) {
    re.lastIndex = i;
    const m = re.exec(text);
    assert.ok(m, `turtle: unexpected text at ${i}: ${text.slice(i, i + 40)}`);
    i = re.lastIndex;
    const kinds = ["prefix", "iri", "string", "lang", "dt", "pname", "a", "punct"];
    const k = kinds.findIndex((_, j) => m[j + 1] !== undefined);
    if (k >= 0) tokens.push({ kind: kinds[k], v: m[k + 1] });
  }
  const prefixes = new Set();
  let t = 0;
  const next = () => tokens[t++];
  const peek = () => tokens[t];
  const term = (allowLiteral) => {
    const x = next();
    assert.ok(x, "turtle: unexpected end");
    if (x.kind === "pname") assert.ok(prefixes.has(x.v.split(":")[0]), `turtle: undeclared prefix in ${x.v}`);
    else if (x.kind === "string" && allowLiteral) {
      if (peek()?.kind === "lang") next();
      else if (peek()?.kind === "dt") {
        next();
        const d = next();
        assert.ok(d.kind === "pname" || d.kind === "iri", "turtle: datatype");
      }
    } else assert.ok(x.kind === "iri", `turtle: unexpected ${x.kind} ${x.v}`);
  };
  while (t < tokens.length) {
    if (peek().kind === "prefix") {
      next();
      const p = next();
      assert.ok(p.kind === "pname" && p.v.endsWith(":"), "turtle: prefix name");
      assert.equal(next().kind, "iri");
      assert.equal(next().v, ".");
      prefixes.add(p.v.slice(0, -1));
      continue;
    }
    term(false);
    for (;;) {
      const verb = next();
      assert.ok(verb.kind === "a" || verb.kind === "pname", `turtle: predicate expected, got ${verb.v}`);
      if (verb.kind === "pname") assert.ok(prefixes.has(verb.v.split(":")[0]));
      term(true);
      while (peek()?.v === ",") {
        next();
        term(true);
      }
      const p = next();
      if (p.v === ".") break;
      assert.equal(p.v, ";", `turtle: ';' or '.' expected, got ${p.v}`);
    }
  }
  return prefixes;
}
