// Domain ontology packs: robustness of loading and writing — overlay provenance, import backups and rollback, broken
// files, concurrent writers, reserved names, pack order, export round trips, links, ambiguous names, inherited keys and
// non-pack input. Runs against build/ with synthetic packs in temp folders — never the real profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const STORE_JS = path.join(ROOT, "build", "ontology", "store.js");
const { OntologyStore } = await import(pathToFileURL(STORE_JS).href);
const { OntologyError } = await import(pathToFileURL(path.join(ROOT, "build", "ontology", "types.js")).href);
const { packExport } = await import(pathToFileURL(path.join(ROOT, "build", "ontology", "export.js")).href);

const FIX = path.join(ROOT, "test", "fixtures", "packs");
const BUILTIN = path.join(FIX, "builtin");
const REFS = { tools: ["spr_run_calc"], rules: ["SPR-004"] };

const made = [];
process.once("exit", () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag = "bulc-onto-rb-") => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  made.push(d);
  return d;
};
const open = (userDir) => OntologyStore.open({ builtinDir: BUILTIN, userDir, refs: REFS });

/** Write a user pack folder: a meta file (requires demo unless given) and the given module texts. */
function writePack(userDir, id, modules = {}, { requires = ["demo"], extraMeta = "" } = {}) {
  const dir = path.join(userDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "00_meta.yaml"), `module: meta\nmeta:\n  id: ${id}\n  title: "${id} 시험 팩"\n  requires: [${requires.join(", ")}]\n${extraMeta}`);
  for (const [name, text] of Object.entries(modules)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const nodesYaml = (body) => `module: nodes\nnodes:\n${body}`;
const errorsOf = (s, id) => s.graph().pack(id).issues.filter((i) => i.level === "error");
const MARK = "SECRET-MARKER-7f3a";

describe("overlay provenance", () => {
  test("an overlay that changes rule params without a source is draft; the rule shows the user pack", () => {
    const userDir = tmp();
    writePack(userDir, "u1", { "10_rules.yaml": nodesYaml("  - id: RULE:COV-2P0\n    class: DesignRule\n    props: {params: {limit_m: 3.0, grid_m: 0.5}}\n") });
    const s = open(userDir);
    const n = s.graph().nodes.get("RULE:COV-2P0");
    assert.equal(n.source.status, "draft", "the base pack's verified status does not carry over to changed params");
    assert.match(n.source.note, /changed by pack 'u1' without a source/);
    assert.equal(n.source.title, "Demo Code 5(1)", "the base source is still named");
    const issues = s.graph().pack("u1").issues;
    assert.ok(issues.some((i) => i.code === "overlay_unsourced" && i.level === "warning"));
    assert.deepEqual(s.graph().pack("u1").overlays.get("RULE:COV-2P0"), { base: ["demo"], rule_changes: ["params"], unsourced: true });
    const rule = s.rulesFor(["SPACE:Car-Park"]).rules.find((r) => r.id === "RULE:COV-2P0");
    assert.deepEqual(rule.packs, ["demo", "u1"]);
    assert.deepEqual(rule.user_packs, ["u1"]);
    assert.equal(rule.status, "draft");
  });

  test("an overlay with its own source keeps that source's status; an unsourced label overlay is draft", () => {
    const userDir = tmp();
    fs.cpSync(path.join(FIX, "user", "acme"), path.join(userDir, "acme"), { recursive: true });
    writePack(userDir, "u2", { "10_nodes.yaml": nodesYaml("  - id: RULE:SKIP-2P0\n    class: DesignRule\n    label: \"헤드 간격 별칭\"\n") });
    const s = open(userDir);
    assert.equal(s.graph().nodes.get("RULE:COV-2P0").source.status, "company-material");
    assert.ok(!s.graph().pack("acme").issues.some((i) => i.code === "overlay_unsourced"));
    assert.deepEqual(s.graph().pack("acme").overlays.get("RULE:COV-2P0"), { base: ["demo"], rule_changes: ["params"], unsourced: false });
    // the label is text a user reads as the rule's: changed without a source of its own, the node is draft
    assert.equal(s.graph().nodes.get("RULE:SKIP-2P0").source.status, "draft", "label changed without a source");
    assert.deepEqual(s.graph().pack("u2").overlays.get("RULE:SKIP-2P0"), { base: ["demo"], rule_changes: [], text_changes: ["label"], unsourced: true });
    assert.ok(s.graph().pack("u2").issues.some((i) => i.code === "overlay_unsourced"));
  });

  test("write results carry the overlay and every warning (the overlay warning is not filtered)", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "w1", title: "w1" });
    const r = s.upsertNode("w1", { id: "RULE:COV-2P0", props: { params: { limit_m: 1.5, grid_m: 0.5 } } });
    assert.deepEqual(r.overlay, { base: ["demo"], rule_changes: ["params"], unsourced: true });
    assert.equal(r.node.status, "draft");
    assert.ok(r.warnings.some((w) => w.code === "overlay"));
    assert.ok(r.warnings.some((w) => w.code === "overlay_unsourced"));
    const l = s.link("w1", "CL:DEMO-5-2", "cites", "PAPER:Later");
    assert.deepEqual(l.warnings.map((w) => w.code).sort(), ["dangling", "overlay"]);
    const fresh = s.upsertNode("w1", { id: "PHEN:Own-Node", label: "자체 노드" });
    assert.equal(fresh.overlay, undefined, "a node of the pack's own is no overlay");
  });

  test("import names the overlaid base nodes and the changed rule fields", () => {
    const s = open(tmp());
    const r = s.importPack(path.join(FIX, "user", "acme"));
    assert.deepEqual(r.overlaid, [{ id: "RULE:COV-2P0", base: ["demo"], rule_changes: ["params"], unsourced: false }]);
  });
});

describe("import: backup, files only in the old pack, rollback", () => {
  const stampRe = /[\\/]_backup[\\/]acme-\d{8}-\d{6}(-\d+)?$/;

  test("overwrite moves the old folder to _backup and lists the files only it had", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.importPack(path.join(FIX, "user", "acme"));
    fs.writeFileSync(path.join(userDir, "acme", "20_extra.yaml"), nodesYaml("  - id: PHEN:Extra-One\n    class: Phenomenon\n    label: \"추가 현상\"\n"));
    fs.mkdirSync(path.join(userDir, "acme", "dist"));
    fs.writeFileSync(path.join(userDir, "acme", "dist", "acme.json"), "{}");
    const r = s.importPack(path.join(FIX, "user", "acme"), { overwrite: true });
    assert.equal(r.replaced, true);
    assert.match(r.backup, stampRe);
    assert.deepEqual(r.only_in_previous, ["20_extra.yaml", "dist/acme.json"]);
    assert.ok(fs.existsSync(path.join(r.backup, "20_extra.yaml")), "the old files are kept");
    assert.ok(!fs.existsSync(path.join(userDir, "acme", "20_extra.yaml")));
    assert.deepEqual(s.summaries().map((p) => p.id), ["demo", "acme"], "the backup folder is not loaded as a pack");
    assert.ok(!s.graph().nodes.has("PHEN:Extra-One"));
  });

  test("a replaced module file is copied to _backup", () => {
    const userDir = tmp();
    const s = open(userDir);
    const src = tmp();
    fs.writeFileSync(path.join(src, "40_more.yaml"), nodesYaml("  - id: PHEN:More-One\n    class: Phenomenon\n    label: \"하나\"\n"));
    s.importPack(path.join(src, "40_more.yaml"), { id: "more" });
    fs.writeFileSync(path.join(src, "40_more.yaml"), nodesYaml("  - id: PHEN:More-Two\n    class: Phenomenon\n    label: \"둘\"\n"));
    assert.throws(() => s.importPack(path.join(src, "40_more.yaml"), { id: "more" }), /already has 40_more\.yaml — pass overwrite: true/);
    const r = s.importPack(path.join(src, "40_more.yaml"), { id: "more", overwrite: true });
    assert.match(fs.readFileSync(path.join(r.backup, "40_more.yaml"), "utf8"), /PHEN:More-One/);
    assert.ok(s.graph().nodes.has("PHEN:More-Two") && !s.graph().nodes.has("PHEN:More-One"));
  });

  test("when the new folder cannot be moved in, the previous pack is restored", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.importPack(path.join(FIX, "user", "acme"));
    const before = fs.readdirSync(path.join(userDir, "acme")).sort();
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.basename(String(from)).startsWith(".import-")) throw Object.assign(new Error("simulated failure"), { code: "EXDEV" });
      return real(from, to);
    };
    try {
      assert.throws(() => s.importPack(path.join(FIX, "user", "acme"), { overwrite: true }), /previous pack was restored/);
    } finally {
      fs.renameSync = real;
    }
    assert.deepEqual(fs.readdirSync(path.join(userDir, "acme")).sort(), before);
    assert.ok(!fs.readdirSync(userDir).some((n) => n.startsWith(".import-") || n.startsWith(".lock-")), "no temp folder or lock left");
    const backups = fs.existsSync(path.join(userDir, "_backup")) ? fs.readdirSync(path.join(userDir, "_backup")) : [];
    assert.deepEqual(backups, [], "the backup was moved back");
    assert.equal(s.graph().pack("acme").nodeIds.length, 4);
  });
});

describe("one broken file does not take the tools down", () => {
  test("an alias bomb, an oversized module and an unreadable pack folder are reported; other packs load", () => {
    const userDir = tmp();
    writePack(userDir, "good", { "10_nodes.yaml": nodesYaml("  - id: PHEN:Good-One\n    class: Phenomenon\n    label: \"정상 노드\"\n") });
    const bomb = ["module: nodes", 'a: &a ["x","x","x","x","x","x","x","x","x"]'];
    for (const [k, prev] of [["b", "a"], ["c", "b"], ["d", "c"], ["e", "d"], ["f", "e"], ["g", "f"]]) bomb.push(`${k}: &${k} [${Array(9).fill(`*${prev}`).join(",")}]`);
    bomb.push("nodes: []");
    writePack(userDir, "bomb", { "10_bomb.yaml": bomb.join("\n") + "\n", "20_ok.yaml": nodesYaml("  - id: PHEN:Bomb-Neighbour\n    class: Phenomenon\n    label: \"옆 파일 노드\"\n") });
    const big = writePack(userDir, "big", { "20_ok.yaml": nodesYaml("  - id: PHEN:Big-Neighbour\n    class: Phenomenon\n    label: \"옆 파일\"\n") });
    fs.writeFileSync(path.join(big, "10_huge.yaml"), Buffer.alloc(21 * 1024 * 1024, 0x20));
    const s = open(userDir);
    const t0 = Date.now();
    const ids = s.summaries().map((p) => p.id);
    assert.ok(Date.now() - t0 < 20_000, "loading stays quick");
    assert.deepEqual(ids, ["demo", "big", "bomb", "good"]);
    assert.ok(errorsOf(s, "bomb").some((i) => i.code === "yaml" && /anchors\/aliases/.test(i.message)));
    assert.ok(errorsOf(s, "big").some((i) => i.code === "read" && /larger than 20 MB/.test(i.message)));
    assert.ok(s.graph().nodes.has("PHEN:Bomb-Neighbour") && s.graph().nodes.has("PHEN:Big-Neighbour"), "the other files of the pack still load");
    assert.equal(errorsOf(s, "good").length, 0);
    assert.equal(s.search("정상 노드").hits[0].id, "PHEN:Good-One");
  });
});

describe("several writers on one pack", () => {
  test("writers in separate processes do not lose each other's nodes", async () => {
    const userDir = tmp();
    open(userDir).createPack({ id: "shared", title: "공유" });
    const WRITERS = 4;
    const EACH = 12;
    const script = `
      const [storeUrl, builtinDir, userDir, w, n] = process.argv.slice(1);
      const { OntologyStore } = await import(storeUrl);
      const s = OntologyStore.open({ builtinDir, userDir, refs: { tools: [], rules: [] } });
      for (let i = 0; i < Number(n); i++) s.upsertNode("shared", { id: "PHEN:W" + w + "-N" + i, label: "w" + w + " n" + i });
    `;
    const run = (w) =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(STORE_JS).href, BUILTIN, userDir, String(w), String(EACH)], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${w} exit ${code}: ${err.slice(0, 2000)}`))));
      });
    await Promise.all(Array.from({ length: WRITERS }, (_, w) => run(w)));
    const s = open(userDir);
    const mine = s.graph().pack("shared").nodeIds.filter((id) => id.startsWith("PHEN:W"));
    assert.equal(mine.length, WRITERS * EACH, `every node survives: ${mine.length}`);
    assert.ok(!fs.readdirSync(userDir).some((n) => n.startsWith(".lock-")), "the lock is released");
    assert.ok(!fs.readdirSync(path.join(userDir, "shared")).some((n) => n.endsWith(".tmp")), "no temp file left");
  });

  test("a stale lock left by a crashed writer is taken over", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "stale", title: "stale" });
    const lock = path.join(userDir, ".lock-stale");
    fs.writeFileSync(lock, "99999");
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lock, old, old);
    assert.equal(s.upsertNode("stale", { id: "PHEN:After-Crash", label: "충돌 후" }).created, true);
    assert.ok(!fs.existsSync(lock));
  });

  test("an edit is refused when the file changed on disk after it was read", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "race", title: "race" });
    s.upsertNode("race", { id: "PHEN:First", label: "첫째" });
    const file = path.join(userDir, "race", "90_added.yaml");
    const realRead = fs.readFileSync;
    let done = false;
    // right after the edit read the module (not while a graph is loaded), another program changes the file
    fs.readFileSync = function (p, ...rest) {
      const out = realRead.call(fs, p, ...rest);
      if (!done && String(p) === file) {
        const stack = new Error().stack ?? "";
        if (/readSourceFiles/.test(stack) && /upsertNodes/.test(stack) && !/rawPacks/.test(stack)) {
          done = true;
          fs.writeFileSync(file, `${out}\n# edited elsewhere\n`);
        }
      }
      return out;
    };
    try {
      assert.throws(() => s.upsertNode("race", { id: "PHEN:Second", label: "둘째" }), /changed on disk/);
    } finally {
      fs.readFileSync = realRead;
    }
    assert.ok(done, "the simulated edit happened");
    assert.match(fs.readFileSync(file, "utf8"), /# edited elsewhere/, "the other program's edit is kept");
    assert.ok(!fs.readFileSync(file, "utf8").includes("PHEN:Second"));
  });
});

describe("names Windows cannot hold, and the meta module", () => {
  test("reserved device names and a trailing dot are refused as pack ids", () => {
    const userDir = tmp();
    const s = open(userDir);
    for (const id of ["con", "nul", "aux.txt", "com1", "lpt9", "prn", "a."]) assert.throws(() => s.createPack({ id, title: "x" }), /cannot be used/, id);
    assert.throws(() => s.createPack({ id: "NUL", title: "x" }), /lower case/);
    const src = tmp();
    writePack(src, "devpack", {}, { extraMeta: "" });
    fs.writeFileSync(path.join(src, "devpack", "00_meta.yaml"), 'module: meta\nmeta:\n  id: NUL\n  title: "x"\n');
    assert.throws(() => s.importPack(path.join(src, "devpack")), /cannot be used/);
    assert.throws(() => s.importPack(path.join(FIX, "user", "acme"), { id: "aux" }), /cannot be used/);
    assert.throws(() => s.importPack(path.join(FIX, "user", "acme"), { id: "acme." }), /cannot be used/);
    assert.deepEqual(fs.existsSync(userDir) ? fs.readdirSync(userDir) : [], [], "nothing was written");
  });

  test("nodes are not written into the meta file", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "m1", title: "m1" });
    const meta = fs.readFileSync(path.join(userDir, "m1", "00_meta.yaml"), "utf8");
    for (const module of ["meta", "00_meta.yaml", "00_meta"]) assert.throws(() => s.upsertNode("m1", { id: "PHEN:In-Meta", label: "x" }, module), /meta \(vocabulary\) file/, module);
    assert.equal(fs.readFileSync(path.join(userDir, "m1", "00_meta.yaml"), "utf8"), meta);
    assert.ok(!s.graph().nodes.has("PHEN:In-Meta"));
  });
});

describe("updates of a node's own source", () => {
  test("a partial source merges with the stored one and keeps its status", () => {
    const s = open(tmp());
    s.createPack({ id: "src1", title: "src1" });
    s.upsertNode("src1", { id: "PHEN:Src-Test", label: "출처 시험", source: { title: "가상 문서 A", ref: "p. 3", status: "verified" } });
    const r = s.upsertNode("src1", { id: "PHEN:Src-Test", source: { url: "https://example.org/a" } });
    assert.deepEqual(r.node.source, { title: "가상 문서 A", ref: "p. 3", status: "verified", url: "https://example.org/a" });
    const r2 = s.upsertNode("src1", { id: "PHEN:Src-Test", source: { status: "draft" } });
    assert.equal(r2.node.status, "draft", "a stated status replaces the old one");
    assert.equal(r2.node.source.title, "가상 문서 A");
  });
});

describe("pack order follows meta.requires", () => {
  test("a pack loads after the user packs it requires; a stub of a later pack is a clear error", () => {
    const userDir = tmp();
    writePack(userDir, "a-base", { "10_nodes.yaml": nodesYaml('  - id: PROD:Base-Valve\n    class: Product\n    label: "기준 밸브"\n') });
    writePack(userDir, "0-ext", { "10_nodes.yaml": nodesYaml('  - id: PROD:Base-Valve\n    class: Product\n    summary: "확장 팩이 덧붙인 요약입니다."\n') }, { requires: ["demo", "a-base"] });
    writePack(userDir, "0-orphan", { "10_nodes.yaml": nodesYaml("  - id: PROD:Base-Valve\n    class: Product\n    aliases: [고아]\n") });
    const s = open(userDir);
    assert.deepEqual(s.graph().packs.map((p) => p.raw.id), ["demo", "0-orphan", "a-base", "0-ext"]);
    assert.equal(errorsOf(s, "0-ext").length, 0, JSON.stringify(errorsOf(s, "0-ext")));
    const n = s.graph().nodes.get("PROD:Base-Valve");
    assert.deepEqual(n.packs, ["a-base", "0-ext"]);
    assert.equal(n.summary, "확장 팩이 덧붙인 요약입니다.");
    const e = errorsOf(s, "0-orphan").find((i) => i.code === "later_pack");
    assert.ok(e, JSON.stringify(errorsOf(s, "0-orphan")));
    assert.match(e.message, /defined in pack 'a-base', which loads after '0-orphan' — add 'a-base' to meta\.requires/);
  });

  test("a requires cycle is a warning and both packs still load", () => {
    const userDir = tmp();
    writePack(userDir, "c1", { "10_n.yaml": nodesYaml('  - id: PHEN:C1\n    class: Phenomenon\n    label: "c1"\n') }, { requires: ["demo", "c2"] });
    writePack(userDir, "c2", { "10_n.yaml": nodesYaml('  - id: PHEN:C2\n    class: Phenomenon\n    label: "c2"\n') }, { requires: ["demo", "c1"] });
    const s = open(userDir);
    assert.deepEqual(s.graph().packs.map((p) => p.raw.id), ["demo", "c1", "c2"]);
    assert.ok(s.graph().pack("c1").issues.some((i) => i.code === "requires_cycle" && i.level === "warning"));
    assert.ok(s.graph().nodes.has("PHEN:C1") && s.graph().nodes.has("PHEN:C2"));
  });
});

describe("export → import reproduces the pack", () => {
  test("own definitions (overlay stubs included), own classes and check kinds travel", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "rt", title: "왕복", classes: { FireTest: { prefix: "FTEST", label: "화재 시험" } }, check_kinds: ["fire_test"] });
    s.upsertNode("rt", { id: "FTEST:T-1", label: "가상 시험 1", summary: "가상 시험입니다.", source: { title: "가상 보고서", status: "company-material" } });
    s.upsertNode("rt", {
      id: "RULE:RT-RULE",
      class: "DesignRule",
      label: "시험 규칙",
      summary: "s",
      props: { statement: "가상 시험으로 확인한다.", params: {}, severity: "info", check: "fire_test" },
      rel: [["applies_to", "SPACE:Car-Park"]],
    });
    s.link("rt", "CL:DEMO-5-2", "cites", "PAPER:Demo-2020", "가상 인용");
    s.upsertNode("rt", { id: "RULE:SKIP-2P0", label: "덧씌운 이름" });
    const b = s.build("rt");
    assert.equal(b.ok, true, JSON.stringify(b.errors));
    const exported = JSON.parse(fs.readFileSync(b.paths.json, "utf8"));
    assert.deepEqual(exported.own_vocabulary.check_kinds, ["fire_test"]);
    assert.ok(exported.own_vocabulary.classes.FireTest);
    const stub = exported.nodes.find((n) => n.id === "CL:DEMO-5-2");
    assert.equal(stub.own.label, undefined, "a stub stays a stub");
    const j = s.importPack(b.paths.json, { id: "rt2" });
    assert.equal(j.nodes, exported.nodes.length);
    const g = s.graph();
    assert.equal(errorsOf(s, "rt2").length, 0, JSON.stringify(errorsOf(s, "rt2")));
    assert.ok(g.pack("rt2").vocab.checkKinds.has("fire_test"));
    const own = (id) => Object.fromEntries(packExport(g, id).nodes.map((n) => [n.id, n.own]));
    assert.deepEqual(own("rt2"), own("rt"), "the same definitions, stub included");
    const meta = fs.readFileSync(path.join(userDir, "rt2", "00_meta.yaml"), "utf8");
    assert.match(meta, /check_kinds: \[ ?fire_test ?\]/);
  });
});

describe("pack folders that are links", () => {
  test("a junction to a pack folder is loaded; overwrite import does not replace it", () => {
    const userDir = tmp();
    const target = writePack(tmp(), "linked", { "10_n.yaml": nodesYaml('  - id: PHEN:Linked-One\n    class: Phenomenon\n    label: "링크 노드"\n') });
    fs.mkdirSync(userDir, { recursive: true });
    fs.symlinkSync(target, path.join(userDir, "linked"), "junction");
    const s = open(userDir);
    assert.ok(s.summaries().some((p) => p.id === "linked"));
    assert.ok(s.graph().nodes.has("PHEN:Linked-One"));
    assert.throws(() => s.importPack(path.join(FIX, "user", "acme"), { id: "linked", overwrite: true }), /is a link \(junction\)/);
    assert.ok(fs.existsSync(path.join(target, "10_n.yaml")), "the link target is untouched");
    assert.ok(fs.lstatSync(path.join(userDir, "linked")).isSymbolicLink(), "the link is still there");
  });
});

describe("names that match several nodes", () => {
  test("every lookup lists the candidates (rules_for too: no class is preferred); an id always wins", () => {
    const userDir = tmp();
    writePack(userDir, "amb", {
      "10_n.yaml": nodesYaml('  - id: SPACE:Amb-Space\n    class: SpaceType\n    label: "중복 이름"\n  - id: PHEN:Amb-Phen\n    class: Phenomenon\n    label: "중복 이름"\n  - id: RULE:AMB-RULE\n    class: DesignRule\n    label: "중복 규칙"\n    props: {statement: "가상 규칙.", params: {}, severity: info, check: null}\n    rel:\n      - [applies_to, SPACE:Amb-Space]\n'),
    });
    const s = open(userDir);
    const both = (e) => e instanceof OntologyError && /matches 2 nodes/.test(e.message) && e.message.includes("PHEN:Amb-Phen") && e.message.includes("SPACE:Amb-Space");
    assert.throws(() => s.rulesFor(["중복 이름"]), both);
    assert.throws(() => s.describe("중복 이름"), both);
    const r = s.rulesFor(["SPACE:Amb-Space"]);
    assert.equal(r.targets[0].id, "SPACE:Amb-Space");
    assert.ok(r.rules.some((x) => x.id === "RULE:AMB-RULE"));
    assert.equal(s.describe("SPACE:Amb-Space").id, "SPACE:Amb-Space", "an id always wins");
  });
});

describe("inherited object keys are not vocabulary", () => {
  test("constructor / toString / hasOwnProperty are refused as status, relation or class", () => {
    const userDir = tmp();
    const s = open(userDir);
    s.createPack({ id: "proto", title: "proto" });
    assert.throws(() => s.upsertNode("proto", { id: "PHEN:Proto-1", label: "x", source: { title: "t", status: "constructor" } }), OntologyError);
    assert.throws(() => s.link("proto", "PHEN:Skip-Effect", "toString", "PAPER:Demo-2020"), /unknown relation/);
    assert.throws(() => s.upsertNode("proto", { id: "PHEN:Proto-2", label: "x", rel: [["hasOwnProperty", "PAPER:Demo-2020"]] }), OntologyError);
    assert.ok(!s.graph().nodes.has("PHEN:Proto-1") && !s.graph().nodes.has("PHEN:Proto-2"));
    writePack(userDir, "badvocab", {}, { extraMeta: 'classes:\n  "bad name": {prefix: BADN, label: "x"}\nrelations:\n  "not ok!": {label: "x"}\n' });
    const s2 = open(userDir);
    assert.ok(errorsOf(s2, "badvocab").length >= 2);
    assert.equal(Object.hasOwn(s2.graph().vocab.classes, "bad name"), false, "an invalid class name is not added");
    assert.equal(Object.hasOwn(s2.graph().vocab.relations, "not ok!"), false, "an invalid relation name is not added");
    assert.equal(s2.graph().vocab.classes.constructor, undefined, "vocabulary maps have no prototype");
  });
});

describe("import refuses what is not a pack, without quoting it", () => {
  test("plain YAML, broken YAML, invalid JSON, JSON without nodes and folders without meta or nodes", () => {
    const userDir = tmp();
    const s = open(userDir);
    const src = tmp();
    const cases = [
      ["notes.yaml", `title: ${MARK}\nitems: [1, 2]\n`, /not a pack module/],
      ["broken.yaml", `module: nodes\nnodes: [ {id: ${MARK}, label: [\n`, /not a pack module/],
      ["data.json", `{ "${MARK}": `, /not valid JSON/],
      ["other.json", JSON.stringify({ note: MARK }), /not a pack export/],
    ];
    for (const [name, text, re] of cases) {
      fs.writeFileSync(path.join(src, name), text);
      assert.throws(
        () => s.importPack(path.join(src, name), { id: "x-import" }),
        (e) => e instanceof OntologyError && re.test(e.message) && !e.message.includes(MARK),
        name,
      );
    }
    const folder = path.join(src, "folder");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "readme.yaml"), `text: ${MARK}\n`);
    assert.throws(() => s.importPack(folder), (e) => /not an ontology pack/.test(e.message) && !e.message.includes(MARK));
    assert.deepEqual(fs.existsSync(userDir) ? fs.readdirSync(userDir) : [], [], "nothing was written");
  });
});

describe("search", () => {
  test("Korean particles and question words do not hide a match", () => {
    const s = open(tmp());
    assert.equal(s.search("스키핑이 뭐야").hits[0]?.id, "PHEN:Skip-Effect");
    assert.equal(s.search("스키핑은?").hits[0]?.id, "PHEN:Skip-Effect");
    assert.ok(s.search("헤드의 수평거리는").hits.some((h) => h.id === "CL:DEMO-5-1"));
    assert.ok(s.search("수평거리 2.0").hits.some((h) => h.id === "RULE:COV-2P0"), "a number with a dot is one word");
  });
});
