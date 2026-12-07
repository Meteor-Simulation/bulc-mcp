// Regression tests for the layout checker (bulc_onto_check_layout) from the second review: enclosed floor, rules checked
// without coverage, attach under obstructions, kept heads below ducts, obstacle words, walls inside the area, heads on two
// levels, RTI values, cost of polygon outlines and stray heads, and arguments that are unusable or not used.
// Runs against build/ (npm run build first) with the synthetic demo pack and a synthetic user pack written to a temp folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const mod = (p) => import(pathToFileURL(path.join(ROOT, "build", p)).href);
const { OntologyStore } = await mod("ontology/store.js");
const { layoutFromArgs, layoutFromFiles, formatLayoutReport } = await mod("ontology/layout.js");
const { ontoCheckLayout } = await mod("local-tools/onto-check.js");

const FIX = path.join(ROOT, "test", "fixtures", "packs");
const REFS = { tools: ["spr_run_calc"], rules: ["SPR-004"] };
const NO_COV = "(no coverage rule)";

const made = [];
process.once("exit", () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bulc-onto-layout2-"));
  made.push(d);
  return d;
};

// synthetic rules with the params the demo pack lacks (values are fictional)
const PACK = {
  "00_meta.yaml": `module: meta
meta:
  id: review2x
  title: "배치 검사 시험 팩 2"
  title_en: "layout checker test pack 2"
  version: "0.1.0"
  namespace: "urn:example:review2x#"
  prefix: review2x
`,
  "10_rules.yaml": `module: rules
nodes:
  - id: RULE:RV-COV-2P1
    class: DesignRule
    label: "수평거리 2.1 m"
    label_en: "horizontal distance ≤ 2.1 m"
    summary: "시험용 가상 규칙입니다."
    props: {statement: "각 부분에서 가장 가까운 헤드까지의 수평거리는 2.1 m 이하로 한다.", params: {limit_m: 2.1, grid_m: 0.05}, severity: error, check: coverage}
    source: {title: "시험용 가상 기준 1", status: draft}
  - id: RULE:RV-ATT
    class: DesignRule
    label: "부착면 0.3 m (예외 검토)"
    label_en: "mounting surface ≤ 0.3 m (exceptions reviewed)"
    summary: "덕트·선반·보 아래 헤드와 종속 헤드는 검토하는 가상 규칙입니다."
    props: {statement: "헤드와 부착면 사이는 0.3 m 이하로 한다. 덕트·선반·보 아래 헤드와 종속 헤드는 예외 조항으로 검토한다.", params: {max_m: 0.3, review_roles: [dep, dependent, open], review_under_kinds: [duct, shelf, beam]}, severity: error, check: attach}
    source: {title: "시험용 가상 기준 2", status: draft}
  - id: RULE:RV-QR-RTI
    class: DesignRule
    label: "조기반응형 (RTI 50 이하)"
    label_en: "quick-response (RTI ≤ 50)"
    summary: "조기반응형 헤드를 RTI 로 판정하는 가상 규칙입니다."
    props: {statement: "헤드는 조기반응형(RTI 50 이하)으로 한다.", params: {head_type: quick-response, rti_max: 50}, severity: error, check: qr_heads}
    source: {title: "시험용 가상 기준 3", status: draft}
`,
};

function store() {
  const userDir = tmp();
  fs.mkdirSync(path.join(userDir, "review2x"));
  for (const [f, text] of Object.entries(PACK)) fs.writeFileSync(path.join(userDir, "review2x", f), text);
  return OntologyStore.open({ builtinDir: path.join(FIX, "builtin"), userDir, refs: REFS });
}

const s = store();
const run = (args) => s.checkLayout(layoutFromArgs(args));
const pick = (rep, id) => rep.results.find((r) => r.rule === id);
const H = (id, x, y, z = 2.8, extra = {}) => ({ id, x, y, z, type: "closed", response: "QR", ...extra });
const two = [H("A", 1, 1.5), H("B", 3, 1.5)];
/** Writes a space and a layout file and returns their parsed layout. */
function files(space, layout) {
  const dir = tmp();
  const sp = path.join(dir, "space.json");
  const lay = path.join(dir, "layout.json");
  fs.writeFileSync(sp, JSON.stringify(space));
  fs.writeFileSync(lay, JSON.stringify(layout));
  return { sp, lay, L: () => layoutFromFiles(sp, lay) };
}
const tool = (args) => ontoCheckLayout.run(args, { onto: s });

describe("H1 — a check without a coverage rule is REVIEW, with or without area", () => {
  test("arguments without area", () => {
    const rep = run({ rules: ["RULE:SKIP-2P0"], heads: two });
    assert.equal(pick(rep, "RULE:SKIP-2P0").verdict, "PASS");
    const none = pick(rep, NO_COV);
    assert.equal(none?.verdict, "REVIEW");
    assert.match(none.note, /no coverage rule selected/);
    assert.match(none.note, /no area was given either/);
    assert.equal(rep.verdict, "REVIEW");
    assert.match(formatLayoutReport(rep), /REVIEW \(no coverage rule\)/);
  });

  test("space file without ev_zone or domain_xb", () => {
    const f = files({ ceiling_m: 3 }, { heads: [{ id: "M1", x: 1, y: 1, z: 2.8, role: "main" }, { id: "M2", x: 4, y: 1, z: 2.8, role: "main" }] });
    const L = f.L();
    L.rules.push("RULE:SKIP-2P0");
    const rep = s.checkLayout(L);
    assert.equal(pick(rep, NO_COV)?.verdict, "REVIEW");
    assert.equal(rep.verdict, "REVIEW");
  });

  test("only MANUAL checklist rules: no extra row, still never PASS", () => {
    const rep = run({ rules: ["RULE:DET-NOTE"], heads: two });
    assert.equal(pick(rep, NO_COV), undefined);
    assert.equal(rep.verdict, "REVIEW");
  });
});

describe("H2 — points enclosed by touching obstacles are not floor", () => {
  const area = { xb: [0, 12, 0, 12] };
  const grid = (skip) => {
    const hs = [];
    for (let x = 1; x < 12; x += 2) for (let y = 1; y < 12; y += 2) if (!skip(x, y)) hs.push(H(`h${x}_${y}`, x, y));
    return hs;
  };
  const cov = (heads, obstacles) => {
    const rep = run({ rules: ["RULE:RV-COV-2P1"], area, heads, obstacles });
    return pick(rep, "RULE:RV-COV-2P1");
  };
  const boxes = (kind, list) => list.map((xb, i) => ({ id: `${kind}${i}`, kind, xb }));

  test("a core drawn as four or three boxes meeting at one point", () => {
    const heads = grid((x, y) => x > 4 && x < 8 && y > 4 && y < 8);
    const whole = cov(heads, boxes("column", [[4, 8, 4, 8]]));
    assert.equal(whole.verdict, "PASS");
    assert.equal(whole.measured, 1.414);
    const four = cov(heads, boxes("column", [[4, 6, 4, 6], [6, 8, 4, 6], [4, 6, 6, 8], [6, 8, 6, 8]]));
    assert.equal(four.verdict, "PASS", JSON.stringify(four.details.at));
    assert.equal(four.measured, 1.414);
    // drawn as walls: no wall has floor on both of its long sides, so no through-wall review either
    const three = cov(heads, boxes("wall", [[4, 8, 4, 6], [4, 6, 6, 8], [6, 8, 6, 8]]));
    assert.equal(three.verdict, "PASS", three.note);
    assert.equal(three.measured, 1.414);
  });

  test("a shaft against the area edge drawn as two boxes; a wall along the edge drawn as segments end to end", () => {
    const shaft = grid((x, y) => x > 9 && y > 3 && y < 9);
    const s2 = cov(shaft, boxes("column", [[9, 12, 3, 6], [9, 12, 6, 9]]));
    assert.equal(s2.verdict, "PASS", JSON.stringify(s2.details.at));
    assert.equal(s2.measured, 1.414);
    const wallHeads = grid((x, y) => y < 2.5).concat([1, 3, 5, 7, 9, 11].map((x) => H(`w${x}`, x, 3.2)));
    const segs = cov(wallHeads, boxes("wall", [0, 3, 6, 9].map((x) => [x, x + 3, 0, 2.5])));
    assert.equal(segs.verdict, "PASS", JSON.stringify(segs.details.at));
    assert.equal(segs.measured, 1.414);
  });

  test("file mode: a thin wall along the edge in two segments gives the same maximum as one segment", () => {
    const heads = [0.75, 2.25, 3.75, 5.25].map((x, i) => ({ id: `N${i + 1}`, x, y: 2.15, z: 2.9, role: "main", response: "QR" }));
    const measure = (walls) => {
      const L = files({ ev_zone: { xb: [0, 6, 0, 3.4] }, ceiling_m: 3, walls }, { heads, mode: "closed" }).L();
      L.rules.push("RULE:RV-COV-2P1");
      return pick(s.checkLayout(L), "RULE:RV-COV-2P1");
    };
    const one = measure([{ id: "W", xb: [0, 6, 0, 0.2] }]);
    const split = measure([{ id: "W1", xb: [0, 3, 0, 0.2] }, { id: "W2", xb: [3, 6, 0, 0.2] }]);
    assert.equal(one.verdict, "PASS");
    assert.equal(one.measured, 2.089, "exact maximum 2.0893 m");
    assert.equal(split.verdict, "PASS", JSON.stringify(split.details.at));
    assert.equal(split.measured, one.measured);
  });
});

describe("H3 — attach: heads under a listed obstruction or of a listed role are REVIEW", () => {
  const beam = { id: "B", kind: "beam", xb: [0, 10, 2, 2.4], z: [2.4, 3.0] };
  const att = (heads, obstacles = [beam]) => pick(run({ rules: ["RULE:RV-ATT"], heads, obstacles, ceiling_m: 3 }), "RULE:RV-ATT");

  test("0.1 m or 0.5 m under a beam: neither PASS nor FAIL from its underside", () => {
    for (const z of [2.3, 1.9]) {
      const r = att([H("u", 5, 2.2, z)]);
      assert.equal(r.verdict, "REVIEW", String(z));
      assert.equal(r.items[0].obstacle, "B");
      assert.match(r.items[0].issue, /under beam B/);
      assert.equal(r.measured, null);
      assert.deepEqual(r.details.measured_from, { surface_z: 0, ceiling: 0 });
    }
  });

  test("review_roles names heads without a thermal element: the head type decides", () => {
    // a dependent head given without a type is an open head: reviewed, with its role in the item
    const open = att([{ id: "d", x: 0, y: 0, z: 2.0, role: "dep" }], []);
    assert.equal(open.verdict, "REVIEW");
    assert.equal(open.items[0].role, "dep");
    assert.equal(open.items[0].type, "open");
    // a closed head has a thermal element: it is measured whatever its role, and 1.0 m below the ceiling fails
    const closed = att([{ id: "m", x: 0, y: 0, z: 2.0, type: "closed", role: "dep" }], []);
    assert.equal(closed.verdict, "FAIL");
    assert.equal(closed.measured, 1);
    assert.equal(closed.items[0].type, "closed");
    assert.deepEqual(closed.details.review_roles, ["dep", "dependent", "open"]);
  });

  test("a closed head away from the beam is still measured from the ceiling", () => {
    const r = att([H("c", 5, 5, 2.5), H("u", 5, 2.2, 2.3)]);
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.measured, 0.5);
    assert.deepEqual(r.items.map((i) => i.head), ["c", "u"]);
  });
});

describe("H4 — kept existing heads count as heads below ducts and obstacles", () => {
  test("duct_below: the only head below the duct is a kept existing head", () => {
    const f = files(
      { domain_xb: [0, 3, 2, 3.5], ceiling_m: 3, ceiling_obstructions: [{ id: "D1", kind: "duct", xb: [0, 3, 2, 3.5], z: [2.4, 2.8] }], existing_heads: [{ id: "E1", x: 1.5, y: 2.75, z: 2.3, keep: true }] },
      { heads: [{ id: "T1", x: 1.5, y: 2.75, z: 2.9, role: "main", response: "QR" }] },
    );
    const L = f.L();
    L.rules.push("RULE:DUCT-1P0", "RULE:COV-2P0");
    const d = pick(s.checkLayout(L), "RULE:DUCT-1P0");
    assert.equal(d.verdict, "PASS", JSON.stringify(d.items));
  });

  test("obstruction: a kept existing head below the pipe satisfies it", () => {
    const f = files(
      { domain_xb: [0, 4, 0, 3], ceiling_m: 3, ceiling_obstructions: [{ id: "P", kind: "pipe", xb: [1.8, 2.2, 0, 3], z: [2.6, 2.8] }], existing_heads: [{ id: "E", x: 2, y: 1.5, z: 2.5, keep: true }] },
      { heads: [{ id: "A", x: 1, y: 1.5, z: 2.9, role: "main", response: "QR" }] },
    );
    const L = f.L();
    L.rules.push("RULE:OBS-3X");
    const o = pick(s.checkLayout(L), "RULE:OBS-3X");
    assert.equal(o.verdict, "PASS", JSON.stringify(o.items));
    assert.deepEqual(o.details.satisfied_by_head_below, ["P"]);
  });
});

describe("M1 — zone_flow needs the supply pressure when the rule gives one", () => {
  test("flow alone is REVIEW, flow and pressure PASS, low pressure FAIL", () => {
    const heads = [1, 2, 3].map((x) => ({ id: `D${x}`, x, y: 0, type: "open", zone: "Z" }));
    const flow = (supply) => pick(run({ rules: ["RULE:FLOW-80"], heads, supply }), "RULE:FLOW-80");
    const r = flow({ flow_Lmin: 400 });
    assert.equal(r.verdict, "REVIEW");
    assert.match(r.note, /pressure_MPa is missing — the rule asks for 0\.1 MPa/);
    assert.equal(flow({ flow_Lmin: 400, pressure_MPa: 0.1 }).verdict, "PASS");
    assert.equal(flow({ flow_Lmin: 400, pressure_MPa: 0.05 }).verdict, "FAIL");
  });
});

describe("M2 — obstacle kinds: synonyms mapped, unknown kinds refused", () => {
  const clr = (kind) => pick(run({ rules: ["RULE:CLR-50"], heads: [H("a", 1.55, 1.25)], obstacles: [{ id: "C", kind, xb: [1.0, 1.5, 1.0, 1.5] }] }), "RULE:CLR-50");

  test("column and wall words", () => {
    for (const kind of ["pillar", "pillars", "columns", "Column ", "기둥"]) {
      const r = clr(kind);
      assert.equal(r.verdict, "FAIL", kind);
      assert.equal(r.items[0].kind, "column", kind);
      assert.equal(r.items[0].limit_m, 0.5, kind);
    }
    for (const kind of ["walls", "벽"]) {
      const r = clr(kind);
      assert.equal(r.verdict, "FAIL", kind);
      assert.equal(r.items[0].kind, "wall", kind);
      assert.equal(r.items[0].limit_m, 0.1, kind);
    }
  });

  test("an unknown kind is refused with the accepted kinds, without echoing it", () => {
    assert.throws(
      () => clr("partition-XYZ"),
      (err) => /not a known obstacle kind — use column, wall, duct, shelf, beam, pipe, light/.test(err.message) && !err.message.includes("XYZ"),
    );
    assert.throws(() => clr(7), /not a known obstacle kind/);
  });
});

describe("M3 — a full-height wall inside the area with floor on both sides", () => {
  const heads = [H("a", 1.2, 1), H("b", 1.2, 3), H("c", 3.7, 1), H("d", 3.7, 3)];
  const area = { xb: [0, 5.4, 0, 4] };
  const cov = (obstacles, hs = heads) => pick(run({ rules: ["RULE:RV-COV-2P1"], area, heads: hs, obstacles }), "RULE:RV-COV-2P1");

  test("a coverage PASS through the wall becomes REVIEW with a note in both languages", () => {
    const r = cov([{ id: "W", kind: "wall", xb: [4.0, 4.2, 0, 4] }]);
    assert.equal(r.verdict, "REVIEW");
    assert.equal(r.measured, 1.972, "the strip behind the wall is reached through it");
    assert.match(r.note, /through walls/);
    assert.match(r.note, /each enclosed room as its own area/);
    assert.match(r.note, /벽/);
    assert.deepEqual(r.details.dividing_walls, ["W"]);
    // a stub wall from the edge also has floor on both sides
    assert.equal(cov([{ id: "S", kind: "wall", xb: [2.4, 2.6, 0, 2] }]).verdict, "REVIEW");
  });

  test("a perimeter wall or a column does not count; FAIL stays FAIL", () => {
    assert.equal(cov([{ id: "E", kind: "wall", xb: [5.2, 5.4, 0, 4] }]).verdict, "PASS");
    assert.equal(cov([{ id: "E", kind: "wall", xb: [5.2, 5.6, -0.5, 4.5] }]).verdict, "PASS", "wall reaching past the edge");
    assert.equal(cov([{ id: "C", kind: "column", xb: [2.4, 2.6, 1.9, 2.1] }]).verdict, "PASS");
    const f = cov([{ id: "W", kind: "wall", xb: [4.0, 4.2, 0, 4] }], heads.slice(0, 2));
    assert.equal(f.verdict, "FAIL");
  });
});

describe("M4 — skip_pairs: heads at clearly different heights are not pairs", () => {
  test("heads above and below a duct at the same plan position", () => {
    const heads = [H("T1", 2, 1.5, 2.9), H("U1", 2, 1.5, 2.3), H("T2", 4.5, 1.5, 2.9), H("U2", 4.5, 1.5, 2.3)];
    const r = pick(run({ rules: ["RULE:SKIP-2P0"], heads }), "RULE:SKIP-2P0");
    assert.equal(r.verdict, "PASS", JSON.stringify(r.items));
    assert.equal(r.measured, 2.5);
    assert.equal(r.details.pairs_other_level, 2);
    assert.match(r.note, /heights more than 0\.5 m apart/);
  });

  test("heads 0.3 m apart in height, or without z, are still pairs", () => {
    assert.equal(pick(run({ rules: ["RULE:SKIP-2P0"], heads: [H("a", 0, 0, 2.9), H("b", 1, 0, 2.6)] }), "RULE:SKIP-2P0").verdict, "FAIL");
    assert.equal(pick(run({ rules: ["RULE:SKIP-2P0"], heads: [H("a", 0, 0, 2.9), { id: "b", x: 1, y: 0, type: "closed" }] }), "RULE:SKIP-2P0").verdict, "FAIL");
  });
});

describe("M5 — layout_file rti_qr: only an RTI within rti_max or a response type marks quick-response", () => {
  const qr = (rti, rule = "RULE:RV-QR-RTI") => {
    const L = files({ domain_xb: [0, 4, 0, 3], ceiling_m: 3 }, { heads: [{ id: "M1", x: 1, y: 1, z: 2.8, role: "main" }], rti_qr: rti }).L();
    L.rules.push(rule);
    const rep = s.checkLayout(L);
    return { r: pick(rep, rule), notes: rep.notes };
  };

  test("numbers against rti_max", () => {
    assert.equal(qr(50).r.verdict, "PASS");
    const high = qr(200).r;
    assert.equal(high.verdict, "FAIL");
    assert.deepEqual(high.items[0], { head: "M1", rti: 200, rti_max: 50 });
    // a rule without rti_max cannot judge an RTI
    const demo = qr(50, "RULE:QR-ZONE").r;
    assert.equal(demo.verdict, "REVIEW");
    assert.match(demo.items[0].issue, /gives no rti_max/);
  });

  test("response types, and values that are neither", () => {
    assert.equal(qr("QR").r.verdict, "PASS");
    assert.equal(qr("SR").r.verdict, "FAIL");
    for (const v of [null, false, true, "none", { a: 1 }]) {
      const { r, notes } = qr(v);
      assert.equal(r.verdict, "REVIEW", JSON.stringify(v));
      assert.ok(notes.some((n) => /rti_qr is neither an RTI number nor a response type/.test(n)), JSON.stringify(v));
    }
  });
});

describe("M11 / M12 — cost of polygon outlines and stray heads", () => {
  const lattice = (dx = 0, dy = 0) => {
    const heads = [];
    for (let i = 0; i < 69; i++) for (let j = 0; j < 35; j++) heads.push(H(`h${i}_${j}`, dx + 1.45 + i * 2.9, dy + 1.45 + j * 2.9));
    return heads;
  };

  test("200 m × 100 m with rounded corners as a 260-vertex polygon and 2,415 heads", () => {
    const pts = [];
    for (const [cx, cy, a0] of [[195, 95, 0], [5, 95, 90], [5, 5, 180], [195, 5, 270]])
      for (let q = 0; q <= 64; q++) {
        const a = ((a0 + (90 * q) / 64) * Math.PI) / 180;
        pts.push([cx + 5 * Math.cos(a), cy + 5 * Math.sin(a)]);
      }
    assert.equal(pts.length, 260);
    const heads = [];
    for (let i = 0; i < 69; i++) for (let j = 0; j < 35; j++) heads.push(H(`h${i}_${j}`, 1.45 + i * (197.1 / 68), 1.45 + j * (97.1 / 34)));
    const t0 = performance.now();
    const r = pick(run({ rules: ["RULE:RV-COV-2P1"], area: { polygon: pts }, heads }), "RULE:RV-COV-2P1");
    const ms = performance.now() - t0;
    assert.ok(ms < 8000, `${ms.toFixed(0)} ms`);
    assert.equal(r.verdict, "PASS");
    assert.equal(r.measured, 2.05);
  });

  test("one stray head far from site coordinates: same cost, and the head is named", () => {
    const off = [200000, 500000];
    const area = { xb: [off[0], off[0] + 69 * 2.9, off[1], off[1] + 35 * 2.9] };
    const t0 = performance.now();
    const rep = run({ rules: ["RULE:RV-COV-2P1"], area, heads: [...lattice(...off), H("stray", 0, 0)] });
    const ms = performance.now() - t0;
    assert.ok(ms < 8000, `${ms.toFixed(0)} ms`);
    const r = pick(rep, "RULE:RV-COV-2P1");
    assert.equal(r.verdict, "PASS");
    assert.equal(r.measured, 2.051);
    assert.ok(rep.notes.some((n) => /^1 head\(s\) lie more than 1000 m outside the area: stray — usually a unit \(mm\) or origin mistake/.test(n)), rep.notes.join(" | "));
    assert.ok(!run({ rules: ["RULE:RV-COV-2P1"], area: { xb: [0, 4, 0, 3] }, heads: [H("near", 50, 50), ...two] }).notes.some((n) => /outside the area/.test(n)));
  });
});

describe("M18 and display — unusable arguments are refused, unused ones reported", () => {
  test("numbers and coordinates that cannot be used are refused", () => {
    assert.throws(() => run({ rules: ["RULE:COV-2P0"], area: { xb: [0, 4, 0, 3] }, heads: [H("a", 1e308, 0)] }), /beyond ±1e8 m — check units/);
    assert.throws(() => run({ rules: ["RULE:ATT-30"], heads: two, ceiling_m: "abc" }), /ceiling_m must be a number/);
    assert.throws(() => run({ rules: ["RULE:ATT-30"], heads: [H("a", 0, 0, 2.5, { surface_z: "x" })], ceiling_m: 3 }), /heads\[0\]\.surface_z must be a number/);
    assert.throws(() => run({ rules: ["RULE:FLOW-80"], heads: two, supply: { flow_Lmin: 400, pressure_MPa: "abc" } }), /supply\.pressure_MPa must be a number/);
    assert.throws(() => run({ rules: ["RULE:FLOW-80"], heads: two, supply: { flow: 400 } }), /unknown key\(s\) flow/);
    assert.throws(() => run({ rules: ["RULE:SYS-WET"], heads: two, system: 1 }), /system must be text/);
    assert.throws(() => run({ rules: ["RULE:SKIP-2P0"], heads: two, space: { a: 1 } }), /space must be a list of ids/);
    assert.throws(() => run({ rules: ["RULE:SKIP-2P0"], heads: [{ id: "a", x: 0, y: 0, type: 5 }] }), /heads\[0\]\.type must be text/);
    assert.throws(() => run({ rules: ["RULE:SKIP-2P0"], heads: [{ id: "a", x: "0x10", y: 0 }] }), /heads\[0\] needs numeric x and y/);
  });

  test("zero-size areas are refused, not passed", () => {
    assert.throws(() => run({ rules: ["RULE:COV-2P0"], area: { xb: [1, 1, 0, 2] }, heads: two }), /zero size/);
    assert.throws(() => run({ rules: ["RULE:COV-2P0"], area: { polygon: [[0, 0], [1, 1], [2, 2]] }, heads: two }), /no area/);
    const f = files({ domain_xb: [0, 4, 3, 3] }, { heads: [] });
    assert.throws(() => f.L(), /space_file domain_xb has zero size/);
  });

  test("head ids: duplicates and objects are refused", () => {
    assert.throws(() => run({ rules: ["RULE:SKIP-2P0"], heads: [H("a", 0, 0), H("a", 3, 0)] }), /heads\[1\] has the same id as heads\[0\]/);
    assert.throws(() => run({ rules: ["RULE:SKIP-2P0"], heads: [{ id: { n: 1 }, x: 0, y: 0 }] }), /heads\[0\]\.id must be text or a number/);
    const f = files({ domain_xb: [0, 4, 0, 3], existing_heads: [{ id: "SECRET-7", x: 1, y: 1, z: 2.8, keep: true }] }, { heads: [{ id: "SECRET-7", x: 2, y: 1, z: 2.8 }] });
    assert.throws(
      () => f.L(),
      (err) => /space_file existing_heads \(kept\)\[0\] has the same id as layout_file heads\[0\]/.test(err.message) && !err.message.includes("SECRET"),
    );
  });

  test("a value just over a limit is printed with the digits that show it", () => {
    const duct = { id: "D", kind: "duct", xb: [0, 4, 1, 2.0000001], z: [2.5, 2.8] };
    const r = pick(run({ rules: ["RULE:DUCT-1P0"], heads: [H("A", 1, 0.5, 2.9)], obstacles: [duct], ceiling_m: 3 }), "RULE:DUCT-1P0");
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.measured, 1.0000001);
    assert.notEqual(String(r.measured), String(r.limit));
  });

  test("space_file entries are named by position, not echoed", () => {
    const f = files({ domain_xb: [0, 4, 0, 3], space_types: ["SECRET room text"] }, { heads: [] });
    assert.throws(
      () => s.checkLayout(f.L()),
      (err) => /no design rule applies to space_file space_types\[0\]/.test(err.message) && !err.message.includes("SECRET"),
    );
    const L = files({ domain_xb: [0, 4, 0, 3], space_types: ["SECRET room text"] }, { heads: [] }).L();
    L.rules.push("RULE:SKIP-2P0");
    const rep = s.checkLayout(L);
    assert.ok(rep.notes.some((n) => /^space_file space_types\[0\]: not one space type/.test(n)));
    assert.ok(!rep.notes.some((n) => n.includes("SECRET")));
  });

  test("unknown argument, head and obstacle keys, and a 3-D area, are named in the notes", async () => {
    const res = await tool({ rules: ["RULE:COV-2P0"], area: { xb: [0, 4, 0, 3, 0, 3] }, heads: [{ ...two[0], height: 3 }, two[1]], obstacles: [{ kind: "column", xb: [3.8, 4, 0, 0.2], h: 1 }], colour: "red" });
    assert.ok(!res.isError, res.content[0].text);
    const notes = res.structuredContent.notes;
    assert.ok(notes.some((n) => /^argument\(s\) not used: colour/.test(n)), notes.join(" | "));
    assert.ok(notes.some((n) => /^head key\(s\) not used: height \(1\)/.test(n)), notes.join(" | "));
    assert.ok(notes.some((n) => /^obstacle key\(s\) not used: h/.test(n)), notes.join(" | "));
    assert.ok(notes.some((n) => /^area xb z1, z2 not used/.test(n)), notes.join(" | "));
  });

  test("tool: lists and objects sent as JSON text are read; files win over inline values and the result says so", async () => {
    const res = await tool({ rules: "RULE:SKIP-2P0", heads: JSON.stringify(two), area: JSON.stringify({ xb: [0, 4, 0, 3] }) });
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(pick(res.structuredContent, "RULE:SKIP-2P0").verdict, "PASS");
    assert.deepEqual(res.structuredContent.summary.area, { xb: [0, 4, 0, 3] });
    const open = [1, 2].map((x) => ({ id: `D${x}`, x, y: 0, type: "open", zone: "Z" }));
    const flow = await tool({ rules: ["RULE:FLOW-80"], heads: open, supply: JSON.stringify({ flow_Lmin: 400, pressure_MPa: 0.1 }) });
    assert.equal(pick(flow.structuredContent, "RULE:FLOW-80").verdict, "PASS", flow.content[0].text);
    const bad = await tool({ rules: ["RULE:SKIP-2P0"], heads: "not a list" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /heads must be a list/);
    const f = files({ domain_xb: [0, 4, 0, 3], ceiling_m: 3 }, { heads: [{ id: "M1", x: 1, y: 1.5, z: 2.8, role: "main" }, { id: "M2", x: 3, y: 1.5, z: 2.8, role: "main" }] });
    const both = await tool({ space_file: f.sp, layout_file: f.lay, rules: ["RULE:SKIP-2P0"], heads: two, area: { xb: [0, 9, 0, 9] }, ceiling_m: 5 });
    assert.ok(!both.isError, both.content[0].text);
    assert.deepEqual(both.structuredContent.summary.area, { xb: [0, 4, 0, 3] });
    assert.equal(both.structuredContent.summary.ceiling_m, 3);
    assert.ok(both.structuredContent.notes.some((n) => /^argument\(s\) area, heads, ceiling_m not used — space_file and layout_file give the layout/.test(n)));
    const notText = await tool({ space_file: { p: 1 }, layout_file: f.lay, rules: ["RULE:SKIP-2P0"] });
    assert.equal(notText.isError, true);
  });
});
