// Layout checker of the domain ontology (bulc_onto_check_layout) against the synthetic demo pack, with hand-computed values.
// Runs against build/ (npm run build first); user packs are copied into temp folders — never the real profile.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT } from "./helpers.mjs";

const mod = (p) => import(pathToFileURL(path.join(ROOT, "build", "ontology", p)).href);
const { OntologyStore } = await mod("store.js");
const { layoutFromArgs, layoutFromFiles, rectDist, formatLayoutReport } = await mod("layout.js");

const FIX = path.join(ROOT, "test", "fixtures", "packs");
const BUILTIN = path.join(FIX, "builtin");
const REFS = { tools: ["spr_run_calc"], rules: ["SPR-004"] };

const made = [];
process.once("exit", () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (tag = "bulc-onto-layout-") => {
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

const NO_COV = "(no coverage rule)";
/**
 * The one rule result of a check of one rule. A check without a coverage rule also carries the "(no coverage rule)"
 * REVIEW row (unless the rule is a MANUAL checklist item): it is required here, then set aside.
 */
function onlyResult(rep) {
  const own = rep.results.filter((r) => r.rule !== NO_COV);
  assert.equal(own.length, 1, JSON.stringify(rep.results.map((r) => r.rule)));
  const none = rep.results.find((r) => r.rule === NO_COV);
  if (own[0].check === "coverage" || own[0].verdict === "MANUAL") assert.equal(none, undefined);
  else {
    assert.equal(none?.verdict, "REVIEW", "a check without a coverage rule is REVIEW overall");
    assert.notEqual(rep.verdict, "PASS");
  }
  return own[0];
}

describe("layout checker", () => {
  const { s } = store();
  const run = (args) => s.checkLayout(layoutFromArgs(args));
  const one = (args) => onlyResult(run(args));
  const H = (id, x, y, z, extra = {}) => ({ id, x, y, z, type: "closed", response: "QR", ...extra });
  const two = [H("A", 1, 1.5, 2.8), H("B", 3, 1.5, 2.8)];
  const area = { xb: [0, 4, 0, 3] };

  test("rectDist", () => {
    assert.equal(rectDist(0, 0, [1, 2, 1, 2]), Math.SQRT2);
    assert.equal(rectDist(1.5, 1.5, [1, 2, 1, 2]), 0);
  });

  test("coverage PASS: max distance √3.25 at the first worst grid point", () => {
    const r = one({ rules: ["RULE:COV-2P0"], area, heads: two });
    assert.equal(r.verdict, "PASS");
    assert.equal(r.measured, 1.803);
    assert.equal(r.limit, 2.0);
    assert.deepEqual(r.details.at, [0, 0]);
    assert.equal(r.details.points, 63);
    assert.equal(r.details.share_covered, 1);
    assert.equal(r.basis[0].id, "CL:DEMO-5-1");
    assert.equal(r.status, "verified");
  });

  test("coverage FAIL under the overlay's stricter limit (6 of 63 points over 1.8 m)", () => {
    const { s: s2 } = store([["user", "acme"]]);
    const rep = s2.checkLayout(layoutFromArgs({ rules: ["RULE:COV-2P0"], area, heads: two }));
    const r = rep.results[0];
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.limit, 1.8);
    assert.equal(r.details.points_over, 6);
    assert.equal(r.details.share_covered, 0.9048);
    assert.equal(rep.verdict, "FAIL");
    assert.deepEqual(rep.failed_errors, ["RULE:COV-2P0"]);
    // the limit comes from a user overlay: the result and the text say so
    assert.deepEqual(r.packs, ["demo", "acme"]);
    assert.deepEqual(r.user_packs, ["acme"]);
    assert.match(formatLayoutReport(rep), /RULE:COV-2P0 \(coverage, error[^)]*\) \(overlay: acme\)/);
    assert.deepEqual(one({ rules: ["RULE:COV-2P0"], area, heads: two }).user_packs, [], "built-in only");
  });

  test("coverage over a polygon and without heads or area", () => {
    const tri = one({ rules: ["RULE:COV-2P0"], area: { polygon: [[0, 0], [4, 0], [0, 3]] }, heads: [H("A", 1, 1, 2.8)] });
    assert.equal(tri.verdict, "FAIL");
    assert.equal(tri.measured, 3.162, "corner (4,0) is √10 from the head");
    assert.equal(one({ rules: ["RULE:COV-2P0"], area, heads: [] }).verdict, "FAIL");
    assert.equal(one({ rules: ["RULE:COV-2P0"], heads: two }).verdict, "REVIEW");
  });

  test("skip_pairs counts only closed heads", () => {
    assert.equal(one({ rules: ["RULE:SKIP-2P0"], heads: two }).verdict, "PASS");
    const close = [...two, H("C", 2, 2.5, 2.8)];
    const f = one({ rules: ["RULE:SKIP-2P0"], heads: close });
    assert.equal(f.verdict, "FAIL");
    assert.equal(f.measured, 1.414);
    assert.deepEqual(f.items.map((i) => `${i.a}-${i.b}`), ["A-C", "B-C"]);
    const open = [...two, { id: "C", x: 2, y: 2.5, z: 2.8, type: "open" }];
    const p = one({ rules: ["RULE:SKIP-2P0"], heads: open });
    assert.equal(p.verdict, "PASS");
    assert.equal(p.details.open_heads_excluded, 1);
    assert.equal(one({ rules: ["RULE:SKIP-2P0"], heads: [{ id: "O", x: 0, y: 0, type: "open" }] }).verdict, "N/A");
  });

  test("clearance: columns within 0.5 m and walls within 0.1 m fail; missing obstacles need review", () => {
    const column = { id: "C1", kind: "column", xb: [1.6, 2.0, 0, 0.4] };
    const wall = { id: "W1", kind: "wall", xb: [0, 4, 2.95, 3.05] };
    const ok = one({ rules: ["RULE:CLR-50"], heads: two, obstacles: [column, wall] });
    assert.equal(ok.verdict, "PASS");
    assert.equal(ok.details.min_obstacle_m, 1.253);
    assert.equal(ok.details.min_wall_m, 1.45);
    const bad = one({ rules: ["RULE:CLR-50"], heads: [H("N", 1.3, 0.5, 2.8), H("W", 2, 2.9, 2.8)], obstacles: [column, wall] });
    assert.equal(bad.verdict, "FAIL");
    assert.deepEqual(bad.items.map((i) => `${i.head}/${i.obstacle}/${i.dist_m}`), ["N/C1/0.316", "W/W1/0.05"]);
    assert.equal(one({ rules: ["RULE:CLR-50"], heads: two }).verdict, "REVIEW");
  });

  test("attach: closed heads beyond 0.3 m fail, open heads need review", () => {
    assert.equal(one({ rules: ["RULE:ATT-30"], heads: two, ceiling_m: 3.0 }).verdict, "PASS");
    const f = one({ rules: ["RULE:ATT-30"], heads: [H("A", 1, 1, 2.6)], ceiling_m: 3.0 });
    assert.equal(f.verdict, "FAIL");
    assert.equal(f.measured, 0.4);
    const r = one({ rules: ["RULE:ATT-30"], heads: [...two, { id: "O", x: 2, y: 2, z: 2.6, type: "open" }], ceiling_m: 3.0 });
    assert.equal(r.verdict, "REVIEW");
    assert.deepEqual(r.details.by_role_m, { closed: [0.2], open: [0.4] });
    assert.equal(one({ rules: ["RULE:ATT-30"], heads: two }).verdict, "REVIEW", "no ceiling");
  });

  test("qr_heads: response types of closed heads", () => {
    assert.equal(one({ rules: ["RULE:QR-ZONE"], heads: two }).measured, "2/2 QR");
    assert.equal(one({ rules: ["RULE:QR-ZONE"], heads: two }).verdict, "PASS");
    assert.equal(one({ rules: ["RULE:QR-ZONE"], heads: [H("A", 0, 0, 2.8, { response: "SR" })] }).verdict, "FAIL");
    assert.equal(one({ rules: ["RULE:QR-ZONE"], heads: [{ id: "A", x: 0, y: 0, type: "closed" }] }).verdict, "REVIEW");
    assert.equal(one({ rules: ["RULE:QR-ZONE"], heads: [{ id: "A", x: 0, y: 0, type: "open" }] }).verdict, "N/A");
  });

  test("system_type", () => {
    assert.equal(one({ rules: ["RULE:SYS-WET"], heads: two, system: "wet" }).verdict, "PASS");
    assert.equal(one({ rules: ["RULE:SYS-WET"], heads: two, system: "dry" }).verdict, "FAIL");
    assert.equal(one({ rules: ["RULE:SYS-WET"], heads: two }).verdict, "REVIEW");
    assert.equal(one({ rules: ["RULE:SYS-WET"], heads: [...two, { id: "O", x: 2, y: 2, type: "open" }], system: "wet" }).verdict, "REVIEW");
  });

  test("zone_flow: every head of a zone with open heads opens together", () => {
    const heads = [
      { id: "M1", x: 0, y: 0, type: "closed", zone: "Z1" },
      { id: "D1", x: 1, y: 0, type: "open", zone: "Z1" },
      { id: "D2", x: 2, y: 0, type: "open", zone: "Z1" },
      { id: "D3", x: 3, y: 0, type: "open", zone: "Z1" },
      { id: "D4", x: 0, y: 2, type: "open", zone: "Z2" },
      { id: "D5", x: 1, y: 2, type: "open", zone: "Z2" },
    ];
    const ok = one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 400, pressure_MPa: 0.1 } });
    assert.equal(ok.verdict, "PASS");
    assert.equal(ok.measured, 320);
    assert.deepEqual(ok.details.zones, { Z1: 4, Z2: 2 });
    // the rule also gives p_MPa 0.1: the flow alone does not pass it
    const noPressure = one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 400 } });
    assert.equal(noPressure.verdict, "REVIEW");
    assert.match(noPressure.note, /pressure_MPa is missing/);
    assert.equal(one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 300 } }).verdict, "FAIL");
    assert.equal(one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 400 }, design_heads: 6 }).measured, 480);
    assert.equal(one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 400, pressure_MPa: 0.08 } }).verdict, "FAIL");
    assert.equal(one({ rules: ["RULE:FLOW-80"], heads }).verdict, "REVIEW", "no supply");
    assert.equal(one({ rules: ["RULE:FLOW-80"], heads: two, supply: { flow_Lmin: 400 } }).verdict, "REVIEW", "closed heads only and no design_heads");
  });

  test("duct_below and obstruction", () => {
    const duct = { id: "DU", kind: "duct", xb: [0, 4, 1.0, 2.2], z: [2.5, 2.8] };
    const top = [H("A", 1, 0.5, 2.9), H("B", 3, 2.7, 2.9)];
    const f = one({ rules: ["RULE:DUCT-1P0"], heads: top, obstacles: [duct], ceiling_m: 3 });
    assert.equal(f.verdict, "FAIL");
    assert.equal(f.measured, 1.2);
    // a head below covers the 4 m centre line within the coverage limit (2.0 m) of the coverage rule checked with it
    const withCov = run({ rules: ["RULE:DUCT-1P0", "RULE:COV-2P0"], area, heads: [...top, H("U", 2, 1.6, 2.3)], obstacles: [duct], ceiling_m: 3 });
    const d = withCov.results.find((r) => r.rule === "RULE:DUCT-1P0");
    assert.equal(d.verdict, "PASS");
    assert.equal(d.details.coverage_limit_m, 2);
    const noCov = one({ rules: ["RULE:DUCT-1P0"], heads: [...top, H("U", 2, 1.6, 2.3)], obstacles: [duct], ceiling_m: 3 });
    assert.equal(noCov.verdict, "REVIEW", "without a coverage rule the length cannot be judged");
    assert.match(noCov.items[0].issue, /no coverage rule/);
    assert.equal(one({ rules: ["RULE:DUCT-1P0"], heads: top, obstacles: [{ ...duct, xb: [0, 4, 1.0, 1.8] }], ceiling_m: 3 }).verdict, "PASS", "0.8 m wide");
    assert.equal(one({ rules: ["RULE:DUCT-1P0"], heads: top, obstacles: [], ceiling_m: 3 }).verdict, "N/A");
    const narrow = { id: "P", kind: "pipe", xb: [1.8, 2.2, 0, 3], z: [2.6, 2.8] };
    const o = one({ rules: ["RULE:OBS-3X"], heads: [H("A", 1, 1.5, 2.9)], obstacles: [narrow], ceiling_m: 3 });
    assert.equal(o.verdict, "FAIL", "0.8 m < 3 × 0.4 m and not below");
    assert.equal(o.items[0].need_m, 1.2);
    assert.equal(o.measured, 2, "distance / width = 0.8 / 0.4");
    assert.equal(o.limit, 3);
    assert.equal(o.unit, "× 폭 / × width");
    assert.equal(one({ rules: ["RULE:OBS-3X"], heads: [H("A", 0.5, 1.5, 2.9)], obstacles: [narrow], ceiling_m: 3 }).verdict, "PASS");
    assert.equal(one({ rules: ["RULE:OBS-3X"], heads: [H("A", 1, 1.5, 2.5)], obstacles: [narrow], ceiling_m: 3 }).verdict, "PASS", "below the pipe");
  });

  test("rules without a machine check are MANUAL; missing params need review", () => {
    const rep = run({ rules: ["RULE:DET-NOTE", "RULE:SIM-CHECK"], heads: two });
    assert.deepEqual(rep.results.map((r) => r.verdict), ["MANUAL", "MANUAL"]);
    assert.match(rep.results.find((r) => r.rule === "RULE:SIM-CHECK").note, /BULC/);
    // nothing was machine-checked: never PASS, and the closing line says so
    assert.equal(rep.verdict, "REVIEW");
    assert.equal(rep.machine_checked, 0);
    assert.match(formatLayoutReport(rep), /no rule was machine-checked/);
    const { s: s2 } = store([["broken", "bad"]]);
    const r = s2.checkLayout(layoutFromArgs({ rules: ["RULE:No-Params"], area, heads: two })).results[0];
    assert.equal(r.verdict, "REVIEW");
    assert.match(r.note, /limit_m/);
  });

  test("space ids select the rules of the space and its parents", () => {
    const rep = run({ space: ["SPACE:Charging-Area"], area, heads: two, ceiling_m: 3, system: "wet", obstacles: [] });
    const ids = rep.results.map((r) => r.rule).sort();
    assert.deepEqual(ids, ["RULE:ATT-30", "RULE:COV-2P0", "RULE:DET-NOTE", "RULE:QR-ZONE", "RULE:SIM-CHECK", "RULE:SKIP-2P0", "RULE:SYS-WET"]);
    assert.ok(rep.notes.some((n) => n.includes("RULE:DUCT-1P0")), "child-condition rules are named, not checked");
    assert.equal(rep.verdict, "PASS");
    assert.throws(() => run({ heads: two }), /space|rules/);
    assert.throws(() => run({ rules: ["CL:DEMO-5-1"], heads: two }), /not a DesignRule/);
  });

  test("space_file + layout_file (reference format) — hand-computed results", () => {
    const L = layoutFromFiles(path.join(FIX, "layout", "space.json"), path.join(FIX, "layout", "layout.json"));
    assert.equal(L.existing.length, 1, "only kept existing heads");
    const rep = s.checkLayout(L);
    const by = Object.fromEntries(rep.results.map((r) => [r.rule, r]));
    assert.deepEqual(Object.keys(by).sort(), ["RULE:ATT-30", "RULE:CLR-50", "RULE:COV-2P0", "RULE:FLOW-80", "RULE:SKIP-2P0", "RULE:SYS-WET"]);
    assert.equal(by["RULE:COV-2P0"].verdict, "PASS");
    assert.equal(by["RULE:COV-2P0"].measured, 1.803);
    // (2, 0) — the column's free face on the area edge — and (4, 0) are both √3.25 from a head; the first in scan order is reported
    assert.deepEqual(by["RULE:COV-2P0"].details.at, [2, 0]);
    assert.equal(by["RULE:COV-2P0"].details.points, 63, "63 of the 9 × 7 grid points: the column's face points stay, none lies strictly inside");
    // the kept existing head E1 (0, 0) is √3.25 from the new closed head M1 — below the 2.0 m spacing (a warning rule)
    assert.equal(by["RULE:SKIP-2P0"].verdict, "FAIL");
    assert.equal(by["RULE:SKIP-2P0"].measured, 1.803);
    assert.deepEqual(by["RULE:SKIP-2P0"].items, [{ a: "E1", b: "M1", dist_m: 1.803, existing_head: "E1" }]);
    assert.equal(by["RULE:SKIP-2P0"].details.open_heads_excluded, 3);
    assert.equal(by["RULE:CLR-50"].measured, 1.253);
    assert.equal(by["RULE:ATT-30"].verdict, "REVIEW");
    assert.equal(by["RULE:ATT-30"].items.length, 3);
    assert.equal(by["RULE:SYS-WET"].verdict, "REVIEW");
    assert.equal(by["RULE:FLOW-80"].measured, 240);
    // water_supply gives q_Lmin only; the rule also asks for 0.1 MPa
    assert.equal(by["RULE:FLOW-80"].verdict, "REVIEW");
    assert.match(by["RULE:FLOW-80"].note, /pressure_MPa is missing/);
    assert.equal(rep.verdict, "REVIEW");
    assert.ok(rep.notes.some((n) => n.includes("COND:Unknown-Here")));
    assert.throws(() => layoutFromFiles("relative.json", "x.json"), /absolute/);
  });

  test("bad input is explained", () => {
    assert.throws(() => layoutFromArgs({ heads: [{ id: "A", x: "a", y: 1 }] }), /numeric x and y/);
    assert.throws(() => layoutFromArgs({ heads: [], area: { xb: [2, 1, 0, 1] } }), /min before max/);
    assert.throws(() => layoutFromArgs({ heads: [], obstacles: [{ xb: [0, 1, 0, 1] }] }), /kind/);
  });
});

describe("layout checker — exactness, limits and pack text", () => {
  // demo pack + the layoutx user pack (rules with the optional params: grid_m below the minimum, otherwise: review,
  // review_under_kinds, defer_wider_than_m)
  const { s } = store([["user", "layoutx"]]);
  const run = (args) => s.checkLayout(layoutFromArgs(args));
  const pick = (rep, id) => rep.results.find((r) => r.rule === id);
  const one = (args) => onlyResult(run(args));
  const H = (id, x, y, z = 2.8, extra = {}) => ({ id, x, y, z, type: "closed", response: "QR", ...extra });
  const two = [H("A", 1, 1.5), H("B", 3, 1.5)];
  const area = { xb: [0, 4, 0, 3] };
  /** Heads at the centres of an nx × ny lattice over [0,w] × [0,h]. */
  const lattice = (w, h, nx, ny) => {
    const out = [];
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) out.push(H(`h${i}_${j}`, ((i + 0.5) * w) / nx, ((j + 0.5) * h) / ny));
    return out;
  };

  test("an area without a coverage rule is REVIEW, never PASS", () => {
    const rep = run({ rules: ["RULE:SKIP-2P0"], area, heads: two });
    assert.equal(pick(rep, "RULE:SKIP-2P0").verdict, "PASS");
    const none = pick(rep, "(no coverage rule)");
    assert.equal(none.verdict, "REVIEW");
    assert.match(none.note, /no coverage rule selected/);
    assert.match(none.note, /COND:Fire-Resistive/);
    assert.equal(rep.verdict, "REVIEW");
    assert.equal(rep.machine_checked, 1);
    // without an area as well: still REVIEW, and the row says the area is missing too
    const bare = run({ rules: ["RULE:SKIP-2P0"], heads: two });
    assert.equal(pick(bare, "(no coverage rule)").verdict, "REVIEW");
    assert.match(pick(bare, "(no coverage rule)").note, /no area was given either/);
    assert.equal(bare.verdict, "REVIEW");
  });

  test("coverage samples the far edges and finds maxima between grid points", () => {
    // grid 0.5 does not divide 1.23 × 0.77: the last samples sit on the edges, the corner is √(1.23² + 0.77²) away
    const edge = one({ rules: ["RULE:COV-2P0"], area: { xb: [0, 1.23, 0, 0.77] }, heads: [H("a", 0, 0)] });
    assert.equal(edge.verdict, "PASS");
    assert.equal(edge.measured, 1.451);
    assert.deepEqual(edge.details.at, [1.23, 0.77]);
    assert.equal(edge.details.points, 12, "4 × 3 samples, the last of each row and column on the edge");
    // heads 3.1 m apart: the worst point (1.55, 1) lies between the samples at x = 1.5 and 2.0 (1.803 there)
    const mid = one({ rules: ["RULE:COV-2P0"], area: { xb: [0, 3.1, 0, 1] }, heads: [H("a", 0, 0), H("b", 3.1, 0)] });
    const truth = Math.hypot(1.55, 1);
    assert.equal(mid.verdict, "PASS");
    assert.equal(mid.measured, 1.845);
    assert.ok(Math.abs(mid.details.at[0] - 1.55) < 1e-3 && mid.details.at[1] === 1, JSON.stringify(mid.details.at));
    assert.ok(mid.details.max_bound_m >= truth && mid.details.max_bound_m - truth < 3e-4, `bound ${mid.details.max_bound_m} vs ${truth}`);
    assert.ok(mid.details.refined_cells > 0);
  });

  test("coverage at the limit: within tolerance → REVIEW, just over → FAIL with an extra decimal", () => {
    // 2 × 2 heads at spacing sp: the farthest points are sp/√2 away (corners, edge midpoints, the centre)
    const square = (sp) => ({ rules: ["RULE:COV-2P0"], area: { xb: [0, 2 * sp, 0, 2 * sp] }, heads: [H("a", sp / 2, sp / 2), H("b", 1.5 * sp, sp / 2), H("c", sp / 2, 1.5 * sp), H("d", 1.5 * sp, 1.5 * sp)] });
    const tie = one(square(2.8284271)); // sp/√2 = 1.99999998 m: below 2.0 m by less than the refinement can prove
    assert.equal(tie.verdict, "REVIEW");
    assert.match(tie.note, /numerical tolerance/);
    assert.ok(tie.details.max_bound_m >= 2);
    const over = one(square(2.8285)); // sp/√2 = 2.0000516 m
    assert.equal(over.verdict, "FAIL");
    assert.equal(over.measured, 2.0001, "3 decimals would read as the limit");
    const under = one(square(2.828)); // 1.99970 m
    assert.equal(under.verdict, "PASS");
    assert.equal(under.measured, 1.9997, "3 decimals would read as the limit");
    assert.ok(under.details.max_bound_m <= 2);
  });

  test("coverage cost is bounded: 200 m × 100 m with 2,000 heads, and coordinates in millimetres", () => {
    for (const [nx, ny, verdict, measured] of [
      [50, 40, "FAIL", 2.358], // 2,000 heads at 4 m × 2.5 m: √(2² + 1.25²) = 2.3585 m > 2.3 m
      [63, 32, "PASS", 2.227], // 2,016 heads at 3.175 m × 3.125 m: 2.2273 m
    ]) {
      const t0 = performance.now();
      const r = one({ rules: ["RULE:LX-COV-FINE"], area: { xb: [0, 200, 0, 100] }, heads: lattice(200, 100, nx, ny) });
      const ms = performance.now() - t0;
      assert.ok(ms < 8000, `${nx}×${ny}: ${ms.toFixed(0)} ms`);
      assert.equal(r.verdict, verdict);
      assert.equal(r.measured, measured);
      assert.equal(r.details.coarsened, true);
      assert.ok(r.details.points <= 4_000_000);
      assert.match(r.note, /raised to the minimum 0\.01 m/);
      assert.match(r.note, /grid coarsened from 0\.001 m to 0\.07\d* m to stay within 4,000,000 samples/);
    }
    const t0 = performance.now();
    const mm = one({ rules: ["RULE:COV-2P0"], area: { xb: [0, 40000, 0, 30000] }, heads: [H("a", 1000, 1000)] });
    assert.ok(performance.now() - t0 < 1000);
    assert.equal(mm.verdict, "REVIEW");
    assert.match(mm.note, /check units/);
    assert.deepEqual(mm.details.area_extent_m, [40000, 30000]);
  });

  test("obstruction: ratio to the width, a head below satisfies it, wide obstacles are left to duct_below", () => {
    const duct = { id: "DU", kind: "duct", xb: [0, 4, 1.0, 2.5], z: [2.5, 2.8] };
    const pipe = { id: "P", kind: "pipe", xb: [3.0, 3.4, 0, 3], z: [2.6, 2.8] };
    const onlyWide = one({ rules: ["RULE:LX-OBS-DEFER"], heads: [H("A", 1, 0.5, 2.9)], obstacles: [duct], ceiling_m: 3 });
    assert.equal(onlyWide.verdict, "N/A");
    assert.deepEqual(onlyWide.details.deferred_to_duct_below, ["DU"]);
    assert.match(onlyWide.note, /left to the duct rule/);
    const f = one({ rules: ["RULE:LX-OBS-DEFER"], heads: [H("A", 2.2, 0.5, 2.9)], obstacles: [duct, pipe], ceiling_m: 3 });
    assert.equal(f.verdict, "FAIL");
    assert.equal(f.measured, 2, "0.8 m from a 0.4 m pipe");
    assert.deepEqual(f.items.map((i) => `${i.obstacle}/${i.head}/${i.ratio}/${i.need_m}`), ["P/A/2/1.2"]);
    const below = one({ rules: ["RULE:LX-OBS-DEFER"], heads: [H("A", 2.2, 0.5, 2.9), H("U", 3.2, 1.5, 2.4)], obstacles: [pipe], ceiling_m: 3 });
    assert.equal(below.verdict, "PASS");
    assert.deepEqual(below.details.satisfied_by_head_below, ["P"]);
  });

  test("attach: surface_z, a head under a listed obstacle kind is REVIEW, never a PASS or FAIL from its underside", () => {
    const duct = { id: "DU", kind: "duct", xb: [0, 4, 1.0, 2.2], z: [2.5, 2.8] };
    // U hangs 0.2 m below the duct (0.7 m below the ceiling), S 0.2 m below its own surface_z, C 0.2 m below the ceiling
    const r = one({ rules: ["RULE:LX-ATT-UNDER"], heads: [H("U", 2, 1.6, 2.3), H("S", 1, 0.5, 2.5, { surface_z: 2.7 }), H("C", 3, 2.7, 2.8)], obstacles: [duct], ceiling_m: 3 });
    assert.equal(r.verdict, "REVIEW", JSON.stringify(r.items));
    assert.equal(r.measured, 0.2, "S and C, measured from their own surfaces");
    assert.deepEqual(r.details.measured_from, { surface_z: 1, ceiling: 1 });
    assert.deepEqual(r.details.review_under_kinds, ["duct", "shelf", "beam"]);
    assert.deepEqual(r.items.map((i) => `${i.head}/${i.obstacle}`), ["U/DU"]);
    assert.match(r.items[0].issue, /under duct DU/);
    const tooLow = one({ rules: ["RULE:LX-ATT-UNDER"], heads: [H("U", 2, 1.6, 2.1)], obstacles: [duct], ceiling_m: 3 });
    assert.equal(tooLow.verdict, "REVIEW", "0.4 m below the duct is not judged from the duct either");
    assert.equal(tooLow.items[0].obstacle, "DU");
  });

  test("attach under an obstacle without z is REVIEW; the demo rule (no kinds) still measures from the ceiling", () => {
    const shelf = { id: "SH", kind: "shelf", xb: [0, 4, 1.0, 2.2] };
    const r = one({ rules: ["RULE:LX-ATT-UNDER"], heads: [H("U", 2, 1.6, 2.3)], obstacles: [shelf], ceiling_m: 3 });
    assert.equal(r.verdict, "REVIEW");
    assert.match(r.items[0].issue, /without z/);
    assert.equal(one({ rules: ["RULE:ATT-30"], heads: [H("U", 2, 1.6, 2.3)], obstacles: [shelf], ceiling_m: 3 }).verdict, "FAIL");
  });

  test("duct_below: heads below must cover the long axis within the coverage limit", () => {
    const long = { id: "D20", kind: "duct", xb: [0, 20, 1.0, 2.5], z: [2.5, 2.8] };
    const rules = ["RULE:DUCT-1P0", "RULE:COV-2P0"];
    const base = { rules, area: { xb: [0, 20, 0, 3] }, obstacles: [long], ceiling_m: 3 };
    const end = pick(run({ ...base, heads: [H("E", 1, 1.75, 2.3)] }), "RULE:DUCT-1P0");
    assert.equal(end.verdict, "REVIEW");
    assert.equal(end.items[0].uncovered_m, 17, "one head at x = 1 covers [0, 3] of 20 m");
    const heads = [1, 5, 9, 13, 17, 19].map((x, i) => H(`U${i}`, x, 1.75, 2.3));
    assert.equal(pick(run({ ...base, heads }), "RULE:DUCT-1P0").verdict, "PASS");
    assert.equal(pick(run({ ...base, heads: [H("T", 1, 0.5, 2.9)] }), "RULE:DUCT-1P0").verdict, "FAIL", "no head below");
  });

  test("system_type and qr_heads understand synonyms; unknown values need review", () => {
    for (const sys of ["wet", "Wet", "wet pipe", "wet-pipe", "습식"]) assert.equal(one({ rules: ["RULE:SYS-WET"], heads: two, system: sys }).verdict, "PASS", sys);
    for (const sys of ["dry", "건식", "pre-action", "준비작동식", "deluge", "일제살수식", "vacuum", "부압식"]) assert.equal(one({ rules: ["RULE:SYS-WET"], heads: two, system: sys }).verdict, "FAIL", sys);
    const unknown = one({ rules: ["RULE:SYS-WET"], heads: two, system: "steam" });
    assert.equal(unknown.verdict, "REVIEW");
    assert.match(unknown.note, /unknown system/);
    const cond = one({ rules: ["RULE:LX-SYS-REVIEW"], heads: two, system: "dry pipe" });
    assert.equal(cond.verdict, "REVIEW", "otherwise: review");
    assert.match(cond.note, /동결 우려/);
    const qr = (response) => one({ rules: ["RULE:QR-ZONE"], heads: [H("A", 0, 0, 2.8, { response })] }).verdict;
    for (const v of ["QR", "quick", "fast", "quick response", "조기반응", "조기반응형"]) assert.equal(qr(v), "PASS", v);
    for (const v of ["SR", "standard", "표준반응", "표준반응형"]) assert.equal(qr(v), "FAIL", v);
    for (const v of ["mystery", "ESFR"]) assert.equal(qr(v), "REVIEW", v);
  });

  test("kept existing heads: skip_pairs with a new head, response types not confirmed", () => {
    const dir = tmp();
    const spaceFile = path.join(dir, "space.json");
    const layoutFile = path.join(dir, "layout.json");
    const existing = [
      { id: "E1", x: 1.2, y: 1.5, z: 2.9, keep: true },
      { id: "E2", x: 1.4, y: 1.5, z: 2.9, keep: true },
      { id: "E3", x: 3.9, y: 2.9, z: 2.9, keep: false },
    ];
    fs.writeFileSync(spaceFile, JSON.stringify({ domain_xb: [0, 4, 0, 3, 0, 3], ceiling_m: 3, space_types: ["SPACE:Car-Park"], existing_heads: existing }));
    fs.writeFileSync(layoutFile, JSON.stringify({ heads: [{ id: "M1", x: 1, y: 1.5, z: 2.8, role: "main", response: "QR" }, { id: "M2", x: 3, y: 1.5, z: 2.8, role: "main", response: "QR" }] }));
    const L = layoutFromFiles(spaceFile, layoutFile);
    L.rules.push("RULE:QR-ZONE");
    const rep = s.checkLayout(L);
    const skip = pick(rep, "RULE:SKIP-2P0");
    assert.equal(skip.verdict, "FAIL");
    // E1–E2 (both existing) is not reported; every pair has a new head
    assert.deepEqual(skip.items.map((i) => `${i.a}-${i.b}/${i.dist_m}/${i.existing_head}`), ["E1-M1/0.2/E1", "E1-M2/1.8/E1", "E2-M1/0.4/E2", "E2-M2/1.6/E2"]);
    assert.equal(skip.details.pairs_with_existing, 4);
    const qr = pick(rep, "RULE:QR-ZONE");
    assert.equal(qr.verdict, "REVIEW");
    assert.equal(qr.details.existing_not_confirmed, 2);
    assert.match(qr.note, /kept existing head/);
  });

  test("zone_flow: open heads without a zone open together as one group", () => {
    const heads = [{ id: "D1", x: 0, y: 0, type: "open" }, { id: "D2", x: 1, y: 0, type: "open" }, { id: "D3", x: 2, y: 0, type: "open" }, { id: "D4", x: 3, y: 0, type: "open", zone: "Z" }];
    const r = one({ rules: ["RULE:FLOW-80"], heads, supply: { flow_Lmin: 200 } });
    assert.equal(r.verdict, "FAIL");
    assert.equal(r.measured, 240);
    assert.equal(r.details.unzoned_open_heads, 3);
    assert.match(r.note, /without a zone are counted as one group/);
  });

  test("values next to a limit are printed with more decimals; a wall-only clearance failure reports the wall distance", () => {
    const sk = one({ rules: ["RULE:SKIP-2P0"], heads: [H("a", 0, 0), H("b", 1.9996, 0)] });
    assert.equal(sk.verdict, "FAIL");
    assert.equal(sk.measured, 1.9996);
    assert.equal(one({ rules: ["RULE:SKIP-2P0"], heads: [H("a", 0, 0), H("b", 2, 0)] }).verdict, "PASS", "exactly at the limit");
    const wall = { id: "W1", kind: "wall", xb: [0, 4, 2.95, 3.05] };
    const c = one({ rules: ["RULE:CLR-50"], heads: [H("W", 2, 2.9)], obstacles: [wall] });
    assert.equal(c.verdict, "FAIL");
    assert.equal(c.measured, 0.05);
    assert.equal(c.limit, 0.1);
  });

  test("per-head notes are aggregated and long item lists are capped", () => {
    const untyped = Array.from({ length: 60 }, (_, i) => ({ id: `N${i + 1}`, x: i * 3, y: 0, z: 2.8 }));
    const rep = run({ rules: ["RULE:QR-ZONE"], heads: untyped });
    const notes = rep.notes.filter((n) => /without type or role/.test(n));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^60 head\(s\) without type or role — treated as closed: N1, N2, N3, N4, N5, …/);
    const r = onlyResult(rep);
    assert.equal(r.verdict, "REVIEW", "no response type given");
    assert.equal(r.items.length, 50);
    assert.equal(r.truncated, 10);
    assert.match(formatLayoutReport(rep), /\(\+56; 10 not listed in structuredContent\)/);
  });

  test("raw arguments, role and zone names, design_heads", () => {
    const raw = s.checkLayout({ rules: ["RULE:SKIP-2P0"], heads: two });
    assert.equal(onlyResult(raw).verdict, "PASS", "checkLayout parses raw tool arguments itself");
    const ctor = one({ rules: ["RULE:ATT-30"], heads: [{ id: "a", x: 0, y: 0, z: 2.8, role: "constructor" }], ceiling_m: 3 });
    assert.equal(ctor.verdict, "PASS");
    assert.deepEqual(ctor.details.by_role_m, { constructor: [0.2] });
    const zoned = one({ rules: ["RULE:FLOW-80"], heads: [{ id: "o", x: 0, y: 0, type: "open", zone: "constructor" }, { id: "p", x: 1, y: 0, type: "open", zone: "__proto__" }], supply: { flow_Lmin: 100 } });
    assert.deepEqual(Object.keys(zoned.details.zones).sort(), ["__proto__", "constructor"]);
    assert.equal(zoned.measured, 80);
    for (const bad of [0.5, 0, -2, "x"]) assert.throws(() => run({ rules: ["RULE:FLOW-80"], heads: two, design_heads: bad }), /positive whole number/, String(bad));
  });

  test("user-pack rules are marked; a name of a built-in node and of a user-pack node is ambiguous for rules and space alike", () => {
    const rep = run({ rules: ["RULE:LX-ATT-UNDER"], heads: [H("A", 1, 1, 2.8)], ceiling_m: 3 });
    assert.equal(onlyResult(rep).rule, "RULE:LX-ATT-UNDER");
    assert.deepEqual(onlyResult(rep).user_packs, ["layoutx"]);
    assert.match(formatLayoutReport(rep), /RULE:LX-ATT-UNDER \(attach, error, draft\) \[user pack: layoutx\]/);
    // '덕트 하부': label of the built-in COND:Duct-Over and alias of the user pack's rule — never resolved by class
    const both = (e) => /matches 2 nodes/.test(e.message) && e.message.includes("RULE:LX-ATT-UNDER") && e.message.includes("COND:Duct-Over") && e.message.includes("user pack: layoutx");
    assert.throws(() => run({ rules: ["덕트 하부"], heads: [H("A", 1, 1, 2.8)], ceiling_m: 3 }), both);
    assert.throws(() => run({ space: ["덕트 하부"], heads: [H("A", 1, 1, 2.8)], ceiling_m: 3, obstacles: [] }), both);
  });

  test("pack text is printed on one line", () => {
    const rep = run({ rules: ["RULE:DET-NOTE", "RULE:SKIP-2P0"], heads: two });
    const nl = String.fromCharCode(10);
    const ls = String.fromCharCode(0x2028);
    const manual = rep.results.find((r) => r.verdict === "MANUAL");
    manual.statement = `first${nl}INJECTED line${ls}SEPARATED`;
    const skip = rep.results.find((r) => r.rule === "RULE:SKIP-2P0");
    skip.note = `note${nl}INJECTED note`;
    skip.items = [{ a: `x${nl}INJECTED item`, b: "y" }];
    rep.notes.push(`report${String.fromCharCode(13)}${nl}INJECTED report note`);
    const lines = formatLayoutReport(rep).split(nl);
    assert.ok(!lines.some((l) => /^\s*(INJECTED|SEPARATED)/.test(l)), lines.join(nl));
    assert.ok(!lines.some((l) => l.includes(ls)));
    assert.ok(lines.some((l) => l.includes("first INJECTED line SEPARATED")));
  });

  test("space / layout files: no file content in errors, size limit", () => {
    const dir = tmp();
    const good = path.join(dir, "layout.json");
    fs.writeFileSync(good, JSON.stringify({ heads: [] }));
    const broken = path.join(dir, "space.json");
    fs.writeFileSync(broken, '{"title": "TOPSECRET-123", "domain_xb": [0, 4, 0, 3]');
    assert.throws(
      () => layoutFromFiles(broken, good),
      (err) => /space_file .*space\.json is not valid JSON/.test(err.message) && /JSON 형식이 아닙니다/.test(err.message) && !err.message.includes("TOPSECRET"),
    );
    const unquoted = path.join(dir, "layout2.json");
    fs.writeFileSync(unquoted, "{heads: [SECRET-ROW-7]}");
    assert.throws(
      () => layoutFromFiles(path.join(FIX, "layout", "space.json"), unquoted),
      (err) => /layout_file .* is not valid JSON/.test(err.message) && !err.message.includes("SECRET-ROW"),
    );
    const list = path.join(dir, "list.json");
    fs.writeFileSync(list, "[1, 2]");
    assert.throws(() => layoutFromFiles(list, good), /must hold a JSON object/);
    assert.throws(() => layoutFromFiles(path.join(dir, "missing.json"), good), /cannot read space_file .*ENOENT/);
    const big = path.join(dir, "big.json");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 50 * 1024 * 1024 + 1);
    assert.throws(() => layoutFromFiles(big, good), /may be at most 50 MB/);
  });
});
