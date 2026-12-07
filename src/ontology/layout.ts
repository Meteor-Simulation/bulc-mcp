// Layout checker — a sprinkler head layout against the machine parameters of the applicable design rules.
//
// Every limit comes from a rule node's props.params (never from numbers in this file); a rule whose check kind is not a
// machine check, or that lacks its params, gives MANUAL or REVIEW. The only numeric constants below are engineering
// safeguards of the computation itself (sample pitch, sample budget, unit sanity, result size), each named and explained.
//
//   coverage     max distance from any point of the area to the nearest head (new, open and kept existing heads); points
//                strictly inside full-height obstacles are excluded. Sampled on a grid clamped to the area edge plus the
//                polygon vertices / edges, then bounded per grid cell (min over nearby heads of the farthest cell corner)
//                and refined best first (largest bound split first) until the bound is within 0.1 mm of the largest
//                distance found, so the verdict is exact: PASS only when the bound is within the limit, FAIL only when a
//                real point of the area exceeds it, REVIEW when the two straddle the limit (numerical tolerance)
//   skip_pairs   pairs of closed heads closer than min_spacing_m (new heads, and new vs kept existing heads)
//   clearance    every head vs full-height obstacles (columns, walls, …): wall_clear_m for walls, clear_radius_m otherwise
//   attach       mounting surface − z (surface_z of the head, the underside of a duct / shelf / beam it hangs under when
//                the kind is in review_under_kinds, else the ceiling): closed heads above max_m fail, open heads need review
//   qr_heads     closed heads must have the response type head_type (synonyms understood; unknown, or ESFR against QR →
//                REVIEW; kept existing heads not confirmed → REVIEW)
//   system_type  the system must be params.system (synonyms understood); otherwise FAIL, or REVIEW with otherwise: review
//   zone_flow    N × q_head_Lmin for the largest group that opens together (every head of a zone that has open heads, the
//                open heads without a zone as one group, or design_heads) against supply.flow_Lmin (and p_MPa)
//   duct_below   ceiling obstacles wider than width_limit_m need heads below that cover their long axis (coverage limit)
//   obstruction  heads at or above an obstacle's underside must be at least spacing_factor × its width away, unless a head
//                is installed below that obstacle; obstacles wider than defer_wider_than_m are left to duct_below.
//                measured = the smallest distance / width ratio (× width), limit = spacing_factor
import fs from "node:fs";
import path from "node:path";
import { paramChangeText, type Graph, type RuleEntry } from "./graph.js";
import { clipLine, nameText, oneLine } from "./text.js";
import { OntologyError } from "./types.js";

const EPS = 1e-9;
export type Verdict = "PASS" | "FAIL" | "REVIEW" | "MANUAL" | "N/A";

// ── engineering safeguards (not rule values) ───────────────────────────
/** Sample pitch of the coverage grid when the rule gives no grid_m (m). */
const DEFAULT_GRID_M = 0.05;
/** Smallest coverage grid pitch accepted (m) — finer pitches only cost time, the cell bound already makes the verdict exact. */
const MIN_GRID_M = 0.01;
/** Most coverage grid samples per check; above it the grid is coarsened and the result says so. */
const SAMPLE_BUDGET = 4_000_000;
/** An area side longer than this (m) is almost always millimetres given as metres: answer REVIEW before any sampling. */
const MAX_EXTENT_M = 2000;
/** Refinement stops once the bound is this close to the largest distance found (m) — well under the 1 mm display. */
const REFINE_ACCURACY_M = 1e-4;
/** Cells smaller than this (m) are not split further; their bound is kept as it is (it is then within the accuracy). */
const REFINE_MIN_CELL_M = REFINE_ACCURACY_M / 8;
/** Most extra samples spent refining cells (best first); when used up, an unsettled verdict is REVIEW. */
const REFINE_SAMPLE_BUDGET = 2_000_000;
/** Most grid cells held for refinement at once; beyond it only the cells with the largest bounds are kept. */
const CAND_CAP = 200_000;
/** Step used to look just outside an obstacle face (m): a face point counts when the floor beyond it is free. */
const FACE_PROBE_M = 1e-6;
/** Items listed per rule in a result (the rest is counted in `truncated`). */
const MAX_ITEMS = 50;
/** Largest space / layout JSON file read (bytes). */
const MAX_INPUT_FILE_BYTES = 50 * 1024 * 1024;
/** Head ids quoted in an aggregated note. */
const NOTE_IDS = 5;

export interface Head {
  id: string;
  x: number;
  y: number;
  z?: number;
  /** Height of the surface the head is mounted on (underside of the slab, beam, duct …), m. */
  surface_z?: number;
  type: "closed" | "open";
  /** type came from the input (not inferred from the role). */
  typeGiven: boolean;
  response?: string;
  k?: number;
  zone?: string;
  role?: string;
}

export interface Obstacle {
  id: string;
  kind: string;
  xb: [number, number, number, number];
  z?: [number, number];
  width_m?: number;
  /** Floor-to-ceiling obstacle (column, wall, or z spanning the full height). */
  full: boolean;
}

export type Area = { kind: "xb"; xb: [number, number, number, number] } | { kind: "polygon"; pts: [number, number][] };

export interface LayoutInput {
  area?: Area;
  heads: Head[];
  /** Kept existing heads — counted for coverage and skip_pairs, reviewed for qr_heads. */
  existing: Head[];
  /** undefined = not given (obstacle checks answer REVIEW); [] = none. */
  obstacles?: Obstacle[];
  ceiling_m?: number;
  system?: string;
  supply?: { flow_Lmin?: number; pressure_MPa?: number };
  design_heads?: number;
  spaces: string[];
  rules: string[];
  notes: string[];
  files?: { space?: string; layout?: string };
}

export interface CheckResult {
  rule: string;
  label: string;
  check: string | null;
  severity?: string;
  statement?: string;
  verdict: Verdict;
  measured?: number | string | null;
  limit?: number | string | null;
  unit?: string;
  items: Record<string, unknown>[];
  /** Items not listed (more than the result lists per rule). */
  truncated?: number;
  details: Record<string, unknown>;
  note?: string;
  basis: RuleEntry["basis"];
  status?: string;
  via: string[];
  /** Packs that define the rule (base first, overlays after). */
  packs: string[];
  /** The user packs among them (not built-in). */
  user_packs: string[];
  /** Params, check or severity of a built-in rule that a user overlay changed. */
  param_changes?: RuleEntry["param_changes"];
}

export interface LayoutReport {
  verdict: "PASS" | "FAIL" | "REVIEW";
  counts: Record<Verdict, number>;
  failed_errors: string[];
  /** Rules whose machine check gave PASS or FAIL. */
  machine_checked: number;
  results: CheckResult[];
  summary: { heads: number; closed: number; open: number; existing: number; obstacles: number | null; ceiling_m: number | null; area: unknown; rules: number; spaces: string[] };
  notes: string[];
}

// ── input parsing ─────────────────────────────────────────────────────
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

function quad(v: unknown, what: string): [number, number, number, number] {
  if (!Array.isArray(v) || v.length < 4) throw new OntologyError(`${what}: xb must be [x1, x2, y1, y2] in m / xb 는 [x1,x2,y1,y2] 입니다`);
  const a = v.slice(0, 4).map(num);
  if (a.some((x) => x === undefined)) throw new OntologyError(`${what}: xb must hold numbers / xb 는 숫자여야 합니다`);
  const [x1, x2, y1, y2] = a as number[];
  if (x1 > x2 || y1 > y2) throw new OntologyError(`${what}: xb must be [x1, x2, y1, y2] with min before max / 최솟값이 먼저 와야 합니다`);
  return [x1, x2, y1, y2];
}

const ROLE_CLOSED = new Set(["main", "closed"]);
const ROLE_OPEN = new Set(["dep", "dependent", "open"]);

/** Heads parsed without a type or role (treated as closed) — reported once, not per head. */
interface ParseLog {
  untyped: string[];
}

function parseHead(raw: unknown, i: number, log: ParseLog, allClosed = false, what = "heads"): Head {
  if (!isObj(raw)) throw new OntologyError(`${what}[${i}] must be an object {id, x, y, z?, type?} / 헤드 형식 오류`);
  const x = num(raw.x);
  const y = num(raw.y);
  if (x === undefined || y === undefined) throw new OntologyError(`${what}[${i}] needs numeric x and y in m / 헤드 좌표가 필요합니다`);
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id) : `H${i + 1}`;
  const role = typeof raw.role === "string" ? raw.role.trim().toLowerCase() : undefined;
  const t = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : undefined;
  let type: "closed" | "open";
  let typeGiven = true;
  if (allClosed) type = "closed";
  else if (t === "closed" || t === "open") type = t;
  else if (t !== undefined) throw new OntologyError(`${what}[${i}].type must be "closed" or "open" / type 은 closed 또는 open`);
  else if (role && ROLE_OPEN.has(role)) {
    type = "open";
    typeGiven = false;
  } else {
    type = "closed";
    typeGiven = false;
    if (!role || !ROLE_CLOSED.has(role)) log.untyped.push(id);
  }
  const z = num(raw.z);
  const sz = num(raw.surface_z);
  const k = num(raw.k);
  return {
    id,
    x,
    y,
    ...(z !== undefined ? { z } : {}),
    ...(sz !== undefined ? { surface_z: sz } : {}),
    type,
    typeGiven,
    ...(typeof raw.response === "string" && raw.response.trim() ? { response: raw.response.trim() } : {}),
    ...(k !== undefined ? { k } : {}),
    ...(raw.zone !== undefined && raw.zone !== null && String(raw.zone).trim() ? { zone: String(raw.zone).trim() } : {}),
    ...(role ? { role } : {}),
  };
}

function untypedNote(log: ParseLog): string | null {
  const n = log.untyped.length;
  if (!n) return null;
  const ids = log.untyped.slice(0, NOTE_IDS).map((s) => clipLine(s, 40));
  return `${n} head(s) without type or role — treated as closed: ${ids.join(", ")}${n > NOTE_IDS ? ", …" : ""} / type·role 이 없는 헤드 ${n}개는 폐쇄형으로 봅니다`;
}

function parseObstacle(raw: unknown, i: number, ceiling: number | undefined, what = "obstacles"): Obstacle {
  if (!isObj(raw)) throw new OntologyError(`${what}[${i}] must be an object {kind, xb, z?} / 장애물 형식 오류`);
  const kind = typeof raw.kind === "string" ? raw.kind.trim().toLowerCase() : "";
  if (!kind) throw new OntologyError(`${what}[${i}] needs kind (column, wall, duct, shelf, beam, pipe, light) / 장애물 kind 가 필요합니다`);
  const xb = quad(raw.xb, `${what}[${i}]`);
  let z: [number, number] | undefined;
  if (raw.z !== undefined && raw.z !== null) {
    if (!Array.isArray(raw.z) || raw.z.length < 2 || num(raw.z[0]) === undefined || num(raw.z[1]) === undefined)
      throw new OntologyError(`${what}[${i}].z must be [z1, z2] in m / z 는 [z1, z2] 입니다`);
    z = [Math.min(num(raw.z[0])!, num(raw.z[1])!), Math.max(num(raw.z[0])!, num(raw.z[1])!)];
  }
  const width = num(raw.width_m);
  const full = kind === "column" || kind === "wall" || (z !== undefined && ceiling !== undefined && z[0] <= 1e-3 && z[1] >= ceiling - 1e-3);
  return { id: raw.id !== undefined && raw.id !== null ? String(raw.id) : `${kind}${i + 1}`, kind, xb, ...(z ? { z } : {}), ...(width !== undefined ? { width_m: width } : {}), full };
}

function parseArea(raw: unknown): Area | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) return { kind: "xb", xb: quad(raw, "area") };
  if (!isObj(raw)) throw new OntologyError("area must be {xb: [x1,x2,y1,y2]} or {polygon: [[x,y], …]} / area 형식 오류");
  if (raw.xb !== undefined) return { kind: "xb", xb: quad(raw.xb, "area") };
  if (Array.isArray(raw.polygon)) {
    const pts = raw.polygon.map((p, i) => {
      if (!Array.isArray(p) || num(p[0]) === undefined || num(p[1]) === undefined) throw new OntologyError(`area.polygon[${i}] must be [x, y] / 다각형 점 형식 오류`);
      return [num(p[0])!, num(p[1])!] as [number, number];
    });
    // a closing point equal to the first is redundant
    if (pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
    if (pts.length < 3) throw new OntologyError("area.polygon needs at least 3 points / 다각형은 점 3개 이상");
    return { kind: "polygon", pts };
  }
  throw new OntologyError("area must be {xb: [x1,x2,y1,y2]} or {polygon: [[x,y], …]} / area 형식 오류");
}

function parseDesignHeads(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = num(v);
  if (n === undefined || !Number.isInteger(n) || n < 1)
    throw new OntologyError(`${what}design_heads must be a positive whole number (heads that open together) / design_heads 는 양의 정수입니다`);
  return n;
}

function parseSupply(v: unknown): LayoutInput["supply"] | undefined {
  if (!isObj(v)) return undefined;
  const f = num(v.flow_Lmin ?? v.q_Lmin);
  const p = num(v.pressure_MPa ?? v.p_MPa);
  return { ...(f !== undefined ? { flow_Lmin: f } : {}), ...(p !== undefined ? { pressure_MPa: p } : {}) };
}

const idList = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map(String).map((s) => s.trim()).filter(Boolean)
    : typeof v === "string" && v.trim()
      ? v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

/** Tool arguments → layout input. */
export function layoutFromArgs(args: Record<string, unknown>): LayoutInput {
  const notes: string[] = [];
  const log: ParseLog = { untyped: [] };
  const ceiling = num(args.ceiling_m);
  if (!Array.isArray(args.heads)) throw new OntologyError("heads must be a list [{id, x, y, z?, type?, response?, zone?}] / heads 목록이 필요합니다");
  const heads = args.heads.map((h, i) => parseHead(h, i, log));
  let obstacles: Obstacle[] | undefined;
  if (args.obstacles !== undefined && args.obstacles !== null) {
    if (!Array.isArray(args.obstacles)) throw new OntologyError("obstacles must be a list / obstacles 는 목록이어야 합니다");
    obstacles = args.obstacles.map((o, i) => parseObstacle(o, i, ceiling));
  }
  const supply = parseSupply(args.supply);
  const dh = parseDesignHeads(args.design_heads, "");
  const un = untypedNote(log);
  if (un) notes.push(un);
  return {
    area: parseArea(args.area),
    heads,
    existing: [],
    ...(obstacles ? { obstacles } : {}),
    ...(ceiling !== undefined ? { ceiling_m: ceiling } : {}),
    ...(typeof args.system === "string" && args.system.trim() ? { system: args.system.trim() } : {}),
    ...(supply ? { supply } : {}),
    ...(dh !== undefined ? { design_heads: dh } : {}),
    spaces: idList(args.space),
    rules: idList(args.rules),
    notes,
  };
}

function isHead(h: unknown): boolean {
  return isObj(h) && typeof h.typeGiven === "boolean" && (h.type === "closed" || h.type === "open") && typeof h.x === "number" && typeof h.y === "number";
}

/** True when x is already a parsed LayoutInput (not raw tool arguments). */
export function isLayoutInput(x: unknown): x is LayoutInput {
  return (
    isObj(x) &&
    Array.isArray(x.heads) &&
    Array.isArray(x.existing) &&
    Array.isArray(x.notes) &&
    Array.isArray(x.spaces) &&
    Array.isArray(x.rules) &&
    (x.heads as unknown[]).every(isHead) &&
    (x.existing as unknown[]).every(isHead)
  );
}

/** A parsed LayoutInput as it is; raw tool arguments are parsed with layoutFromArgs. */
export function normaliseLayoutInput(x: unknown): LayoutInput {
  if (isLayoutInput(x)) return x;
  if (!isObj(x)) throw new OntologyError("layout input must be an object {space?, rules?, area?, heads, obstacles?, ceiling_m?, …} / 배치 입력 형식 오류");
  return layoutFromArgs(x);
}

function readJson(file: string, what: string): Record<string, unknown> {
  if (!path.isAbsolute(file)) throw new OntologyError(`${what} must be an absolute path / ${what} 는 절대 경로여야 합니다: ${file}`);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (err) {
    throw new OntologyError(`cannot read ${what} ${file} (${(err as NodeJS.ErrnoException).code ?? "error"}) — check the path / 파일을 읽을 수 없습니다`);
  }
  if (!st.isFile()) throw new OntologyError(`${what} ${file} is not a file — give the path of a JSON file / 파일 경로가 아닙니다`);
  if (st.size > MAX_INPUT_FILE_BYTES)
    throw new OntologyError(`${what} ${file} is ${(st.size / 1048576).toFixed(0)} MB — a space or layout file may be at most ${MAX_INPUT_FILE_BYTES / 1048576} MB / 파일이 너무 큽니다`);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new OntologyError(`cannot read ${what} ${file} (${(err as NodeJS.ErrnoException).code ?? "error"}) / 파일을 읽을 수 없습니다`);
  }
  let d: unknown;
  try {
    d = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
  } catch (err) {
    // the parser's message quotes the file; only its position is passed on
    const m = /position (\d+)/.exec(String((err as Error).message));
    throw new OntologyError(`${what} ${file} is not valid JSON${m ? ` (near character ${m[1]})` : ""} — save it as JSON / JSON 형식이 아닙니다`);
  }
  if (!isObj(d)) throw new OntologyError(`${what} ${file} must hold a JSON object {…} / JSON 객체여야 합니다`);
  return d;
}

/**
 * Space model + layout files (the reference format): space {ev_zone.xb | domain_xb, columns, walls, ceiling_obstructions,
 * ceiling_m, sprinkler_system, space_types, conditions, existing_heads[{keep}], water_supply{q_Lmin, p_MPa}};
 * layout {heads[{id,x,y,z,role,zone,surface_z?}], mode?, head_type?, rti_qr?, design_heads?}. mode "closed" = every head is closed.
 */
export function layoutFromFiles(spaceFile: string, layoutFile: string): LayoutInput {
  const sp = readJson(spaceFile, "space_file");
  const lay = readJson(layoutFile, "layout_file");
  const notes: string[] = [];
  const log: ParseLog = { untyped: [] };
  const ceiling = num(sp.ceiling_m);
  const ev = isObj(sp.ev_zone) ? sp.ev_zone.xb : undefined;
  const region = ev ?? sp.domain_xb;
  const area: Area | undefined = region !== undefined ? { kind: "xb", xb: quad(region, ev ? "space_file ev_zone" : "space_file domain_xb") } : undefined;
  const obstacles: Obstacle[] = [];
  const add = (list: unknown, kind: string | null, what: string) => {
    if (!Array.isArray(list)) return;
    list.forEach((o, i) => {
      if (!isObj(o)) throw new OntologyError(`space_file ${what}[${i}] must be an object / 형식 오류`);
      obstacles.push(parseObstacle({ ...o, kind: kind ?? (typeof o.kind === "string" ? o.kind : "duct") }, i, ceiling, `space_file ${what}`));
    });
  };
  add(sp.columns, "column", "columns");
  add(sp.walls, "wall", "walls");
  add(sp.ceiling_obstructions, null, "ceiling_obstructions");
  const mode = typeof lay.mode === "string" ? lay.mode : undefined;
  if (!Array.isArray(lay.heads)) throw new OntologyError("layout_file needs heads: [{id, x, y, z, role, zone}] / heads 가 필요합니다");
  const heads = lay.heads.map((h, i) => parseHead(h, i, log, mode === "closed", "layout_file heads"));
  const response = typeof lay.head_type === "string" ? lay.head_type : lay.rti_qr !== undefined ? "QR" : undefined;
  if (response) for (const h of heads) if (h.type === "closed" && !h.response) h.response = response;
  if (mode === "closed") notes.push("layout mode 'closed': every head is treated as a closed head / 모든 헤드를 폐쇄형으로 봅니다");
  const existing = (Array.isArray(sp.existing_heads) ? sp.existing_heads : [])
    .filter((h) => isObj(h) && h.keep === true)
    .map((h, i) => parseHead({ ...(h as Record<string, unknown>), type: "closed" }, i, log, false, "space_file existing_heads"));
  if (existing.length)
    notes.push(
      `${existing.length} kept existing head(s) of the space file count for coverage and skip_pairs and are reviewed for the response type / 유지하는 기존 헤드는 수평거리·스키핑 검토에 넣고 반응 특성은 검토 대상입니다`,
    );
  const supply = parseSupply(sp.water_supply);
  const dh = parseDesignHeads(lay.design_heads, "layout_file ");
  const un = untypedNote(log);
  if (un) notes.push(un);
  return {
    area,
    heads,
    existing,
    obstacles,
    ...(ceiling !== undefined ? { ceiling_m: ceiling } : {}),
    ...(typeof sp.sprinkler_system === "string" ? { system: sp.sprinkler_system } : {}),
    ...(supply ? { supply } : {}),
    ...(dh !== undefined ? { design_heads: dh } : {}),
    spaces: [...idList(sp.space_types), ...idList(sp.conditions)],
    rules: [],
    notes,
    files: { space: spaceFile, layout: layoutFile },
  };
}

// ── geometry ──────────────────────────────────────────────────────────
export function rectDist(x: number, y: number, r: [number, number, number, number]): number {
  const dx = Math.max(r[0] - x, 0, x - r[1]);
  const dy = Math.max(r[2] - y, 0, y - r[3]);
  return Math.hypot(dx, dy);
}

function inPolygon(x: number, y: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    // on an edge counts as inside
    const cross = (x - xi) * (yj - yi) - (y - yi) * (xj - xi);
    if (Math.abs(cross) < 1e-9 && x >= Math.min(xi, xj) - 1e-9 && x <= Math.max(xi, xj) + 1e-9 && y >= Math.min(yi, yj) - 1e-9 && y <= Math.max(yi, yj) + 1e-9) return true;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const on = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    Math.min(px, qx) - EPS <= rx && rx <= Math.max(px, qx) + EPS && Math.min(py, qy) - EPS <= ry && ry <= Math.max(py, qy) + EPS;
  const d1 = o(cx, cy, dx, dy, ax, ay);
  const d2 = o(cx, cy, dx, dy, bx, by);
  const d3 = o(ax, ay, bx, by, cx, cy);
  const d4 = o(ax, ay, bx, by, dx, dy);
  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) return true;
  if (Math.abs(d1) <= EPS && on(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(d2) <= EPS && on(cx, cy, dx, dy, bx, by)) return true;
  if (Math.abs(d3) <= EPS && on(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(d4) <= EPS && on(ax, ay, bx, by, dx, dy)) return true;
  return false;
}

function rectTouchesPolygon(x0: number, x1: number, y0: number, y1: number, pts: [number, number][]): boolean {
  if (inPolygon(x0, y0, pts) || inPolygon(x1, y0, pts) || inPolygon(x0, y1, pts) || inPolygon(x1, y1, pts)) return true;
  for (const [px, py] of pts) if (px >= x0 - EPS && px <= x1 + EPS && py >= y0 - EPS && py <= y1 + EPS) return true;
  const edges: [number, number, number, number][] = [
    [x0, y0, x1, y0],
    [x1, y0, x1, y1],
    [x1, y1, x0, y1],
    [x0, y1, x0, y0],
  ];
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++)
    for (const e of edges) if (segmentsIntersect(pts[j][0], pts[j][1], pts[i][0], pts[i][1], e[0], e[1], e[2], e[3])) return true;
  return false;
}

/** Strictly inside the rectangle (its faces are reachable floor). */
const strictlyIn = (x: number, y: number, r: [number, number, number, number]) => r[0] + EPS < x && x < r[1] - EPS && r[2] + EPS < y && y < r[3] - EPS;
/** The rectangle [x0,x1]×[y0,y1] lies within r (faces included). */
const rectWithin = (x0: number, x1: number, y0: number, y1: number, r: [number, number, number, number]) => r[0] <= x0 + EPS && x1 <= r[1] + EPS && r[2] <= y0 + EPS && y1 <= r[3] + EPS;

const r3 = (v: number) => Number(v.toFixed(3));
const width = (o: Obstacle) => o.width_m ?? Math.min(o.xb[1] - o.xb[0], o.xb[3] - o.xb[2]);
const inFootprint = (h: Head, o: Obstacle) => o.xb[0] - EPS <= h.x && h.x <= o.xb[1] + EPS && o.xb[2] - EPS <= h.y && h.y <= o.xb[3] + EPS;

/**
 * Value for display: 3 decimals, more (up to 6) when the rounded value would read as the limit although it differs.
 * Verdicts are always taken from the unrounded values.
 */
function disp(v: number, lim?: number | null): number {
  let d = 3;
  let s = Number(v.toFixed(d));
  if (typeof lim === "number") while (d < 6 && s === lim && Math.abs(v - lim) > EPS) s = Number(v.toFixed(++d));
  return s;
}

/** Nearest-head lookup through a uniform bucket grid (ring search with an exact stopping bound). */
class HeadIndex {
  readonly n: number;
  readonly hx: Float64Array;
  readonly hy: Float64Array;
  private readonly x0: number;
  private readonly y0: number;
  private readonly c: number;
  private readonly nx: number;
  private readonly ny: number;
  private readonly start: Int32Array;
  private readonly items: Int32Array;
  /** Squared distance of the last nearest() answer. */
  d2 = Infinity;

  constructor(pts: { x: number; y: number }[]) {
    this.n = pts.length;
    this.hx = Float64Array.from(pts.map((p) => p.x));
    this.hy = Float64Array.from(pts.map((p) => p.y));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < this.n; k++) {
      minX = Math.min(minX, this.hx[k]);
      maxX = Math.max(maxX, this.hx[k]);
      minY = Math.min(minY, this.hy[k]);
      maxY = Math.max(maxY, this.hy[k]);
    }
    const w = maxX - minX;
    const h = maxY - minY;
    // about two heads per bucket; a line or a point of heads still gets a sane bucket size
    this.c = Math.max(Math.sqrt((w * h * 2) / Math.max(this.n, 1)), Math.max(w, h) / (2 * Math.max(this.n, 1)), 1e-6);
    this.x0 = minX;
    this.y0 = minY;
    this.nx = Math.max(1, Math.ceil(w / this.c) + (w / this.c === Math.ceil(w / this.c) ? 1 : 0));
    this.ny = Math.max(1, Math.ceil(h / this.c) + (h / this.c === Math.ceil(h / this.c) ? 1 : 0));
    const cellOf = (k: number) => this.cy(this.hy[k]) * this.nx + this.cx(this.hx[k]);
    const count = new Int32Array(this.nx * this.ny + 1);
    for (let k = 0; k < this.n; k++) count[cellOf(k) + 1]++;
    for (let i = 1; i < count.length; i++) count[i] += count[i - 1];
    this.start = Int32Array.from(count);
    this.items = new Int32Array(this.n);
    const fill = Int32Array.from(count);
    for (let k = 0; k < this.n; k++) this.items[fill[cellOf(k)]++] = k;
  }

  private cx(x: number): number {
    return Math.min(this.nx - 1, Math.max(0, Math.floor((x - this.x0) / this.c)));
  }
  private cy(y: number): number {
    return Math.min(this.ny - 1, Math.max(0, Math.floor((y - this.y0) / this.c)));
  }

  /** Index of the nearest head to (px, py); `hint` (a head index or -1) seeds the search. Sets d2. */
  nearest(px: number, py: number, hint = -1): number {
    let best = Infinity;
    let bi = -1;
    if (hint >= 0) {
      const dx = this.hx[hint] - px;
      const dy = this.hy[hint] - py;
      best = dx * dx + dy * dy;
      bi = hint;
    }
    const cx = this.cx(px);
    const cy = this.cy(py);
    const visit = (i: number, j: number) => {
      const cell = j * this.nx + i;
      for (let t = this.start[cell]; t < this.start[cell + 1]; t++) {
        const k = this.items[t];
        const dx = this.hx[k] - px;
        const dy = this.hy[k] - py;
        const d = dx * dx + dy * dy;
        if (d < best) {
          best = d;
          bi = k;
        }
      }
    };
    for (let r = 0; ; r++) {
      const i0 = cx - r;
      const i1 = cx + r;
      const j0 = cy - r;
      const j1 = cy + r;
      for (let j = Math.max(j0, 0); j <= Math.min(j1, this.ny - 1); j++) {
        if (j === j0 || j === j1) for (let i = Math.max(i0, 0); i <= Math.min(i1, this.nx - 1); i++) visit(i, j);
        else {
          if (i0 >= 0) visit(i0, j);
          if (i1 <= this.nx - 1 && i1 !== i0) visit(i1, j);
        }
      }
      // every head outside the visited square is at least lb away
      let lb = Infinity;
      if (i0 > 0) lb = Math.min(lb, px - (this.x0 + i0 * this.c));
      if (i1 < this.nx - 1) lb = Math.min(lb, this.x0 + (i1 + 1) * this.c - px);
      if (j0 > 0) lb = Math.min(lb, py - (this.y0 + j0 * this.c));
      if (j1 < this.ny - 1) lb = Math.min(lb, this.y0 + (j1 + 1) * this.c - py);
      if (lb === Infinity) break;
      if (lb > 0 && best <= lb * lb) break;
    }
    this.d2 = best;
    return bi;
  }

  /**
   * Upper bound of the nearest-head distance over the rectangle: the min over the four given heads (the nearest heads of
   * its corners) of the distance to the farthest corner. Valid for any heads: a distance is convex, so its largest value
   * over a rectangle is at a corner, and the nearest-head distance is never larger than the distance to one given head.
   */
  cellBound(x0: number, x1: number, y0: number, y1: number, a: number, b: number, c: number, d: number): number {
    return Math.sqrt(Math.min(this.far2(a, x0, x1, y0, y1), this.far2(b, x0, x1, y0, y1), this.far2(c, x0, x1, y0, y1), this.far2(d, x0, x1, y0, y1)));
  }
  private far2(k: number, x0: number, x1: number, y0: number, y1: number): number {
    if (k < 0) return Infinity;
    const fx = Math.max(Math.abs(this.hx[k] - x0), Math.abs(this.hx[k] - x1));
    const fy = Math.max(Math.abs(this.hy[k] - y0), Math.abs(this.hy[k] - y1));
    return fx * fx + fy * fy;
  }
}

/** A rectangle of the coverage search: its corners' nearest heads (h00, h10, h01, h11) and its distance bound. */
interface Cell {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  h: [number, number, number, number];
  ub: number;
}

/** Max-heap of cells by bound (best-first refinement). */
class CellHeap {
  readonly a: Cell[] = [];
  get size(): number {
    return this.a.length;
  }
  peek(): Cell | undefined {
    return this.a[0];
  }
  push(c: Cell): void {
    const a = this.a;
    a.push(c);
    let k = a.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (a[p].ub >= a[k].ub) break;
      [a[p], a[k]] = [a[k], a[p]];
      k = p;
    }
  }
  pop(): Cell | undefined {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length && last) {
      a[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < a.length && a[l].ub > a[m].ub) m = l;
        if (r < a.length && a[r].ub > a[m].ub) m = r;
        if (m === k) break;
        [a[m], a[k]] = [a[k], a[m]];
        k = m;
      }
    }
    return top;
  }
}

// ── synonyms ──────────────────────────────────────────────────────────
const key = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\s_\-·./()]+/g, "");

const RESPONSE: Record<string, string> = {};
for (const w of ["qr", "quick", "quickresponse", "fast", "fastresponse", "조기반응", "조기반응형", "속동", "속동형"]) RESPONSE[w] = "QR";
for (const w of ["sr", "standard", "standardresponse", "표준", "표준반응", "표준반응형", "표준형"]) RESPONSE[w] = "SR";
for (const w of ["esfr", "earlysuppressionfastresponse", "조기진압", "조기진압형", "조기진압용"]) RESPONSE[w] = "ESFR";
const canonResponse = (s: string): string | undefined => (Object.hasOwn(RESPONSE, key(s)) ? RESPONSE[key(s)] : undefined);

const SYSTEM: Record<string, string> = {};
for (const w of ["wet", "wetpipe", "wetsystem", "wetpipesystem", "습식", "습식설비"]) SYSTEM[w] = "wet";
for (const w of ["dry", "drypipe", "drysystem", "drypipesystem", "건식", "건식설비"]) SYSTEM[w] = "dry";
for (const w of ["preaction", "preactionsystem", "준비작동", "준비작동식", "준비작동식설비"]) SYSTEM[w] = "preaction";
for (const w of ["deluge", "delugesystem", "일제살수", "일제살수식", "일제살수식설비"]) SYSTEM[w] = "deluge";
for (const w of ["vacuum", "vacuumsystem", "부압", "부압식", "부압식설비"]) SYSTEM[w] = "vacuum";
const canonSystem = (s: string): string | undefined => (Object.hasOwn(SYSTEM, key(s)) ? SYSTEM[key(s)] : undefined);
const KNOWN_SYSTEMS = "wet, dry, preaction, deluge, vacuum";

// ── checks ────────────────────────────────────────────────────────────
type Outcome = Pick<CheckResult, "verdict"> & OutcomeFields;
type OutcomeFields = { measured?: number | string | null; limit?: number | string | null; unit?: string; items?: Record<string, unknown>[]; details?: Record<string, unknown>; note?: string };
interface CheckCtx {
  rule: RuleEntry;
  /** The smallest limit_m of the coverage rules being checked (for duct_below). */
  coverageLimit?: number;
}

function paramNum(params: Record<string, unknown>, k: string): number | undefined {
  return num(params[k]);
}

function areaBox(a: Area): [number, number, number, number] {
  if (a.kind === "xb") return a.xb;
  const xs = a.pts.map((p) => p[0]);
  const ys = a.pts.map((p) => p[1]);
  return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
}

/** Lattice positions from lo to hi at the given pitch; the last one clamped to hi. */
function lattice(lo: number, hi: number, pitch: number): Float64Array {
  const n = hi > lo ? Math.ceil((hi - lo) / pitch - 1e-9) : 0;
  const out = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) out[i] = i < n ? lo + i * pitch : hi;
  return out;
}

function checkCoverage(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const lim = paramNum(P, "limit_m")!;
  const gridParam = paramNum(P, "grid_m");
  const requested = gridParam && gridParam > 0 ? gridParam : DEFAULT_GRID_M;
  let grid = Math.max(requested, MIN_GRID_M);
  const notes: string[] = [];
  if (grid > requested) notes.push(`grid_m ${requested} raised to the minimum ${MIN_GRID_M} m / 격자 간격을 최소값으로 올렸습니다`);
  if (!L.area) return { verdict: "REVIEW", limit: lim, unit: "m", note: "area is missing — give area {xb} or {polygon} / 검토 영역(area)이 없습니다" };
  const area = L.area;
  const box = areaBox(area);
  const W = box[1] - box[0];
  const H = box[3] - box[2];
  if (W > MAX_EXTENT_M || H > MAX_EXTENT_M)
    return {
      verdict: "REVIEW",
      limit: lim,
      unit: "m",
      details: { area_extent_m: [r3(W), r3(H)] },
      note: `the area is ${r3(W)} m × ${r3(H)} m — check units: coordinates are metres (not millimetres) / 좌표 단위를 확인하십시오(m)`,
    };
  const all = [...L.heads, ...L.existing];
  if (!all.length) return { verdict: "FAIL", limit: lim, unit: "m", note: "no heads / 헤드가 없습니다" };
  const idx = new HeadIndex(all);
  const full = (L.obstacles ?? []).filter((o) => o.full).map((o) => o.xb);
  const poly = area.kind === "polygon" ? area.pts : null;
  const inArea = (x: number, y: number) => (poly ? inPolygon(x, y, poly) : box[0] - EPS <= x && x <= box[1] + EPS && box[2] - EPS <= y && y <= box[3] + EPS);
  /**
   * Floor point: not inside a full-height obstacle; a point on an obstacle face counts only when the floor just beyond
   * that face is free (a wall standing on the area edge hides its whole strip, its inner face stays reachable).
   */
  const freeAmong = (x: number, y: number, obs: [number, number, number, number][]) => {
    for (const r of obs) {
      if (x < r[0] - EPS || x > r[1] + EPS || y < r[2] - EPS || y > r[3] + EPS) continue;
      if (strictlyIn(x, y, r)) return false;
      const probes: [number, number][] = [];
      if (Math.abs(x - r[0]) <= EPS) probes.push([x - FACE_PROBE_M, y]);
      if (Math.abs(x - r[1]) <= EPS) probes.push([x + FACE_PROBE_M, y]);
      if (Math.abs(y - r[2]) <= EPS) probes.push([x, y - FACE_PROBE_M]);
      if (Math.abs(y - r[3]) <= EPS) probes.push([x, y + FACE_PROBE_M]);
      if (!probes.some(([px, py]) => inArea(px, py) && !full.some((o) => px > o[0] && px < o[1] && py > o[2] && py < o[3]))) return false;
    }
    return true;
  };
  const free = (x: number, y: number) => freeAmong(x, y, full);
  const cellOut = (x0: number, x1: number, y0: number, y1: number) => full.some((r) => rectWithin(x0, x1, y0, y1, r)) || (poly !== null && !rectTouchesPolygon(x0, x1, y0, y1, poly));

  // sample budget: coarsen the grid rather than run for minutes
  let xs = lattice(box[0], box[1], grid);
  let ys = lattice(box[2], box[3], grid);
  let coarsened = false;
  if (xs.length * ys.length > SAMPLE_BUDGET) {
    grid = grid * Math.sqrt((xs.length * ys.length) / SAMPLE_BUDGET) * 1.001;
    xs = lattice(box[0], box[1], grid);
    ys = lattice(box[2], box[3], grid);
    coarsened = true;
    notes.push(`grid coarsened from ${requested} m to ${r3(grid)} m to stay within ${SAMPLE_BUDGET.toLocaleString("en")} samples / 표본 수 한도로 격자를 넓혔습니다`);
  }
  const nx = xs.length - 1;
  const ny = ys.length - 1;
  const lim2 = (lim + EPS) * (lim + EPS);

  // lower bound: the largest distance found at a real point of the area (outside obstacles)
  let M2 = -1;
  let at: [number, number] | null = null;
  let n = 0;
  let over = 0;
  let hint = -1;
  /** Distance at a real point of the area: counts towards the maximum. */
  const areaPoint = (x: number, y: number) => {
    if (idx.d2 > M2) {
      M2 = idx.d2;
      at = [x, y];
    }
  };

  // polygon cells crossed by an edge (and their neighbours), for cells whose corners all lie outside
  let edgeCells: Set<number> | null = null;
  if (poly) {
    edgeCells = new Set();
    const cellI = (x: number) => Math.min(Math.max(nx - 1, 0), Math.max(0, Math.floor((x - box[0]) / grid)));
    const cellJ = (y: number) => Math.min(Math.max(ny - 1, 0), Math.max(0, Math.floor((y - box[2]) / grid)));
    for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
      const [x1, y1] = poly[b];
      const [x2, y2] = poly[a];
      const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (grid / 2)));
      for (let s = 0; s <= steps; s++) {
        const ci = cellI(x1 + ((x2 - x1) * s) / steps);
        const cj = cellJ(y1 + ((y2 - y1) * s) / steps);
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) edgeCells.add((cj + dj) * (nx + 2) + (ci + di));
      }
    }
  }

  // coarse pass: the nearest head of every lattice node (kept for the cell bounds) and the distance at the area points
  const stride = nx + 1;
  const nodeH = new Int32Array(stride * (ny + 1));
  const nodeA = new Uint8Array(stride * (ny + 1));
  for (let j = 0; j <= ny; j++) {
    const y = ys[j];
    const rowFull = full.filter((r) => r[2] - EPS <= y && y <= r[3] + EPS);
    if (j > 0) hint = nodeH[(j - 1) * stride];
    for (let i = 0; i <= nx; i++) {
      const x = xs[i];
      const a = inArea(x, y);
      hint = idx.nearest(x, y, hint);
      nodeH[j * stride + i] = hint;
      nodeA[j * stride + i] = a ? 1 : 0;
      // nodes outside the area or inside a full-height obstacle only serve the cell bounds
      if (!a || (rowFull.length && !freeAmong(x, y, rowFull))) continue;
      n++;
      if (idx.d2 > lim2) over++;
      areaPoint(x, y);
    }
  }

  // polygon vertices and edge points at grid pitch are area points too
  if (poly) {
    for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
      const [x1, y1] = poly[b];
      const [x2, y2] = poly[a];
      const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / grid));
      for (let s = 0; s < steps; s++) {
        const x = x1 + ((x2 - x1) * s) / steps;
        const y = y1 + ((y2 - y1) * s) / steps;
        if (!free(x, y)) continue;
        hint = idx.nearest(x, y, hint);
        areaPoint(x, y);
      }
    }
  }
  if (!n && M2 < 0) return { verdict: "REVIEW", limit: lim, unit: "m", note: "no point of the area lies outside the obstacles / 검토할 점이 없습니다" };

  // A cell stays open while its bound may hide a distance larger than the largest found so far (by more than the
  // accuracy) or, as long as nothing found exceeds the limit, a distance over the limit. Every other cell is settled:
  // its bound is final and only its largest value is kept (settledMax).
  const acc = REFINE_ACCURACY_M;
  const open = (ub: number, M: number) => ub > M + acc || (M2 <= lim2 && ub > lim + EPS);
  let settledMax = -Infinity;
  let capped = false;
  let cand: Cell[] = [];
  const M0 = Math.sqrt(Math.max(M2, 0));
  for (let j = 0; j <= Math.max(ny - 1, 0); j++) {
    const j1 = Math.min(j + 1, ny);
    const cy0 = ys[j];
    const cy1 = ys[j1];
    const rowObs = full.filter((r) => r[2] <= cy0 + EPS && cy1 <= r[3] + EPS);
    for (let i = 0; i <= Math.max(nx - 1, 0); i++) {
      const i1 = Math.min(i + 1, nx);
      const cx0 = xs[i];
      const cx1 = xs[i1];
      const k00 = j * stride + i;
      const k10 = j * stride + i1;
      const k01 = j1 * stride + i;
      const k11 = j1 * stride + i1;
      if (poly && !(nodeA[k00] || nodeA[k10] || nodeA[k01] || nodeA[k11]) && !edgeCells!.has(j * (nx + 2) + i)) continue;
      if (rowObs.length && rowObs.some((r) => r[0] <= cx0 + EPS && cx1 <= r[1] + EPS)) continue;
      const ub = idx.cellBound(cx0, cx1, cy0, cy1, nodeH[k00], nodeH[k10], nodeH[k01], nodeH[k11]);
      if (!open(ub, M0)) {
        if (ub > settledMax) settledMax = ub;
        continue;
      }
      cand.push({ x0: cx0, x1: cx1, y0: cy0, y1: cy1, h: [nodeH[k00], nodeH[k10], nodeH[k01], nodeH[k11]], ub });
      if (cand.length >= CAND_CAP) {
        // too many open cells: keep the half with the largest bounds, settle the rest (their bound counts in the result)
        cand.sort((a, b) => b.ub - a.ub);
        for (let k = CAND_CAP / 2; k < cand.length; k++) if (cand[k].ub > settledMax) settledMax = cand[k].ub;
        cand = cand.slice(0, CAND_CAP / 2);
        capped = true;
      }
    }
  }

  // best-first refinement: always split the open cell with the largest bound into halves, sampling the new corners
  const heap = new CellHeap();
  for (const c of cand) heap.push(c);
  cand = [];
  let refinedCells = 0;
  let spent = 0;
  let exhausted = false;
  const node = (x: number, y: number): number => {
    hint = idx.nearest(x, y, hint);
    spent++;
    if (inArea(x, y) && free(x, y)) areaPoint(x, y);
    return hint;
  };
  for (;;) {
    const c = heap.peek();
    if (!c) break;
    const M = Math.sqrt(Math.max(M2, 0));
    if (!open(c.ub, M)) break; // the largest open bound is settled, so every one is
    if (spent >= REFINE_SAMPLE_BUDGET) {
      exhausted = true;
      break;
    }
    heap.pop();
    const splitX = c.x1 - c.x0 > REFINE_MIN_CELL_M;
    const splitY = c.y1 - c.y0 > REFINE_MIN_CELL_M;
    if (!splitX && !splitY) {
      if (c.ub > settledMax) settledMax = c.ub;
      continue;
    }
    refinedCells++;
    const sx = splitX ? [c.x0, (c.x0 + c.x1) / 2, c.x1] : [c.x0, c.x1];
    const sy = splitY ? [c.y0, (c.y0 + c.y1) / 2, c.y1] : [c.y0, c.y1];
    const lx = sx.length - 1;
    const ly = sy.length - 1;
    const hs: number[][] = [];
    for (let j = 0; j <= ly; j++) {
      const row: number[] = [];
      for (let i = 0; i <= lx; i++) {
        const corner = (i === 0 || i === lx) && (j === 0 || j === ly);
        row.push(corner ? c.h[(i === 0 ? 0 : 1) + (j === 0 ? 0 : 2)] : node(sx[i], sy[j]));
      }
      hs.push(row);
    }
    const Mn = Math.sqrt(Math.max(M2, 0));
    for (let j = 0; j < ly; j++)
      for (let i = 0; i < lx; i++) {
        if (cellOut(sx[i], sx[i + 1], sy[j], sy[j + 1])) continue;
        const h: [number, number, number, number] = [hs[j][i], hs[j][i + 1], hs[j + 1][i], hs[j + 1][i + 1]];
        const ub = idx.cellBound(sx[i], sx[i + 1], sy[j], sy[j + 1], h[0], h[1], h[2], h[3]);
        if (open(ub, Mn)) heap.push({ x0: sx[i], x1: sx[i + 1], y0: sy[j], y1: sy[j + 1], h, ub });
        else if (ub > settledMax) settledMax = ub;
      }
  }
  const M = Math.sqrt(Math.max(M2, 0));
  const U = Math.max(M, settledMax, heap.peek()?.ub ?? -Infinity);
  // reported bound rounded up to 0.1 mm (never shown above the limit when the verdict is PASS)
  const Ushow = Math.ceil(U * 1e4) / 1e4;
  const atR = at ? [r3((at as [number, number])[0]), r3((at as [number, number])[1])] : null;
  const verdict: Verdict = M > lim + EPS ? "FAIL" : U <= lim + EPS ? "PASS" : "REVIEW";
  if (verdict === "REVIEW") {
    const why = exhausted
      ? ` (refinement stopped after ${spent.toLocaleString("en")} extra samples)`
      : capped
        ? ` (only the ${(CAND_CAP / 2).toLocaleString("en")} grid cells with the largest bounds were refined)`
        : "";
    notes.push(
      `the largest distance found is ${disp(M, lim)} m but the cell bound allows up to ${Ushow} m${why} — within numerical tolerance of the limit ${lim} m; check by hand / 한계값과 수치 허용오차 안에서 겹칩니다 — 직접 확인하십시오`,
    );
  }
  else if (coarsened && verdict === "PASS") notes.push("the cell bound holds on the coarser grid / 넓힌 격자에서도 상한이 한계 이내입니다");
  return {
    verdict,
    measured: disp(M, lim),
    limit: lim,
    unit: "m",
    items: verdict === "FAIL" ? [{ at: atR, dist_m: disp(M, lim) }] : [],
    details: {
      at: atR,
      points: n,
      points_over: over,
      share_covered: n ? Number(((n - over) / n).toFixed(4)) : null,
      grid_m: r3(grid),
      grid_default: !(gridParam && gridParam > 0),
      coarsened,
      refined_cells: refinedCells,
      max_bound_m: verdict === "PASS" ? Math.min(Ushow, lim) : Ushow,
      heads_counted: all.length,
      area: area.kind === "xb" ? area.xb : area.pts,
    },
    ...(notes.length ? { note: notes.join(" · ") } : {}),
  };
}

function checkSkip(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const lim = paramNum(P, "min_spacing_m")!;
  const th = L.heads.filter((h) => h.type === "closed");
  const ex = L.existing.filter((h) => h.type === "closed");
  if (!th.length) return { verdict: "N/A", limit: lim, unit: "m", note: "no new closed heads / 새 폐쇄형 헤드가 없습니다" };
  // sweep over x: only pairs closer than the limit (and the nearest pair) are looked at; existing–existing pairs are not
  const all = [...th.map((h) => ({ h, isNew: true })), ...ex.map((h) => ({ h, isNew: false }))].sort((a, b) => a.h.x - b.h.x);
  const pairs: { a: string; b: string; dist: number; existing?: string }[] = [];
  let dmin = Infinity;
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      const dx = all[j].h.x - all[i].h.x;
      if (dx >= Math.max(lim, dmin) + EPS) break;
      if (!all[i].isNew && !all[j].isNew) continue;
      const d = Math.hypot(dx, all[j].h.y - all[i].h.y);
      if (d < dmin) dmin = d;
      if (d < lim - EPS) {
        const [a, b] = all[i].h.id <= all[j].h.id ? [all[i], all[j]] : [all[j], all[i]];
        pairs.push({ a: a.h.id, b: b.h.id, dist: d, ...(!a.isNew ? { existing: a.h.id } : !b.isNew ? { existing: b.h.id } : {}) });
      }
    }
  pairs.sort((p, q) => (p.a < q.a ? -1 : p.a > q.a ? 1 : p.b < q.b ? -1 : p.b > q.b ? 1 : 0));
  return {
    verdict: pairs.length ? "FAIL" : "PASS",
    measured: Number.isFinite(dmin) ? disp(dmin, lim) : null,
    limit: lim,
    unit: "m",
    items: pairs.map((p) => ({ a: p.a, b: p.b, dist_m: disp(p.dist, lim), ...(p.existing ? { existing_head: p.existing } : {}) })),
    details: {
      closed_heads: th.length,
      existing_closed_heads: ex.length,
      pairs_below_limit: pairs.length,
      pairs_with_existing: pairs.filter((p) => p.existing).length,
      open_heads_excluded: L.heads.length - th.length,
    },
  };
}

function checkClearance(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const rad = paramNum(P, "clear_radius_m")!;
  const wall = paramNum(P, "wall_clear_m")!;
  if (L.obstacles === undefined) return { verdict: "REVIEW", limit: rad, unit: "m", note: "obstacles not given — list columns and walls (or pass []) / 장애물 목록이 없습니다" };
  const obst = L.obstacles.filter((o) => o.full);
  let minCol: number | null = null;
  let minWall: number | null = null;
  let gov: { d: number; lim: number } | null = null;
  const v: { head: string; obstacle: string; kind: string; d: number; lim: number }[] = [];
  for (const h of L.heads)
    for (const o of obst) {
      const d = rectDist(h.x, h.y, o.xb);
      const isWall = o.kind === "wall";
      if (isWall) minWall = minWall === null ? d : Math.min(minWall, d);
      else minCol = minCol === null ? d : Math.min(minCol, d);
      const lim = isWall ? wall : rad;
      if (!gov || d - lim < gov.d - gov.lim) gov = { d, lim };
      if (d < lim - EPS) v.push({ head: h.id, obstacle: o.id, kind: o.kind, d, lim });
    }
  return {
    verdict: v.length ? "FAIL" : "PASS",
    // the governing pair: the smallest margin to its own limit (column radius or wall clearance)
    measured: gov ? disp(gov.d, gov.lim) : null,
    limit: gov ? gov.lim : rad,
    unit: "m",
    items: v.map((x) => ({ head: x.head, obstacle: x.obstacle, kind: x.kind, dist_m: disp(x.d, x.lim), limit_m: x.lim })),
    details: { min_obstacle_m: minCol === null ? null : disp(minCol, rad), min_wall_m: minWall === null ? null : disp(minWall, wall), radius_limit_m: rad, wall_limit_m: wall, full_height_obstacles: obst.length },
    ...(obst.length ? {} : { note: "no full-height obstacles in the input / 전고 장애물이 없습니다" }),
  };
}

function checkAttach(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const lim = paramNum(P, "max_m")!;
  const underKinds = new Set((Array.isArray(P.review_under_kinds) ? P.review_under_kinds : typeof P.review_under_kinds === "string" ? [P.review_under_kinds] : []).map((k) => String(k).trim().toLowerCase()));
  if (L.ceiling_m === undefined && !L.heads.some((h) => h.surface_z !== undefined))
    return { verdict: "REVIEW", limit: lim, unit: "m", note: "ceiling_m is missing (or give surface_z per head) / 천장 높이(ceiling_m)가 없습니다" };
  const under = (L.obstacles ?? []).filter((o) => !o.full && underKinds.has(o.kind));
  const viol: Record<string, unknown>[] = [];
  const review: Record<string, unknown>[] = [];
  const byRole = new Map<string, Set<number>>();
  let maxClosed: number | null = null;
  const surfaces = { surface_z: 0, obstacle: 0, ceiling: 0 };
  for (const h of L.heads) {
    if (h.z === undefined) {
      review.push({ head: h.id, issue: "z missing / 높이 없음" });
      continue;
    }
    let d: number | undefined;
    let from = "";
    if (h.surface_z !== undefined) {
      d = h.surface_z - h.z;
      from = "surface_z";
    } else if (h.type === "closed" && under.length) {
      const hits = under.filter((o) => inFootprint(h, o));
      const noZ = hits.find((o) => !o.z);
      const above = hits.filter((o) => o.z && o.z[0] > h.z! - EPS).sort((a, b) => a.z![0] - b.z![0]);
      if (above.length) {
        d = above[0].z![0] - h.z;
        from = `${above[0].kind} ${above[0].id}`;
      } else if (noZ) {
        review.push({ head: h.id, obstacle: noZ.id, issue: `under ${noZ.kind} ${noZ.id} without z — measure from its underside / 장애물 높이 없음` });
        continue;
      }
    }
    if (d === undefined) {
      if (L.ceiling_m === undefined) {
        review.push({ head: h.id, issue: "no mounting surface — give ceiling_m or surface_z / 부착면 높이 없음" });
        continue;
      }
      d = L.ceiling_m - h.z;
      from = "ceiling";
    }
    surfaces[from === "surface_z" ? "surface_z" : from === "ceiling" ? "ceiling" : "obstacle"]++;
    const k = h.role ?? h.type;
    if (!byRole.has(k)) byRole.set(k, new Set());
    byRole.get(k)!.add(r3(d));
    if (h.type === "closed") maxClosed = maxClosed === null ? d : Math.max(maxClosed, d);
    if (d < -EPS) viol.push({ head: h.id, dist_m: disp(d, lim), from, issue: "above its mounting surface / 부착면보다 높음" });
    else if (d > lim + EPS) (h.type === "open" ? review : viol).push({ head: h.id, type: h.type, dist_m: disp(d, lim), from });
  }
  return {
    verdict: viol.length ? "FAIL" : review.length ? "REVIEW" : "PASS",
    measured: maxClosed === null ? null : disp(maxClosed, lim),
    limit: lim,
    unit: "m",
    items: [...viol, ...review],
    details: {
      violations: viol.length,
      review: review.length,
      measured_from: surfaces,
      by_role_m: Object.fromEntries([...byRole].map(([k, s]) => [k, [...s].sort((a, b) => a - b)])),
      ...(underKinds.size ? { review_under_kinds: [...underKinds] } : {}),
    },
    ...(review.length && !viol.length ? { note: "open heads, heads without z or heads under an obstacle of unknown height — judge with the obstruction / mounting clauses / 관련 조항과 함께 검토" } : {}),
  };
}

function checkQr(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const raw = String(P.head_type);
  const want = canonResponse(raw) ?? raw.trim().toUpperCase();
  const th = L.heads.filter((h) => h.type === "closed");
  const ex = L.existing.filter((h) => h.type === "closed");
  if (!th.length && !ex.length) return { verdict: "N/A", limit: want, note: "no closed heads / 폐쇄형 헤드가 없습니다" };
  const bad: Record<string, unknown>[] = [];
  const unknown: Record<string, unknown>[] = [];
  for (const h of th) {
    if (!h.response) unknown.push({ head: h.id, issue: "response type not given / 반응 특성 미지정" });
    else {
      const c = canonResponse(h.response);
      if (!c) unknown.push({ head: h.id, response: clipLine(h.response, 40), issue: "unknown response type — use QR, SR or ESFR / 알 수 없는 반응 특성" });
      // an ESFR head has a fast-response element: whether it meets a QR requirement is the rule's call, not a FAIL
      else if (c === "ESFR" && want === "QR") unknown.push({ head: h.id, response: c, issue: "ESFR head — confirm the rule accepts it as quick-response / ESFR 헤드의 조기반응형 인정 여부 확인" });
      else if (c !== want) bad.push({ head: h.id, response: c });
    }
  }
  const exReview = ex
    .filter((h) => !h.response || canonResponse(h.response) !== want)
    .map((h) => ({ head: h.id, existing: true, response: h.response ? (canonResponse(h.response) ?? clipLine(h.response, 40)) : null, issue: "kept existing head — response not confirmed / 기존 헤드 반응 특성 확인" }));
  const ok = th.length - bad.length - unknown.length;
  return {
    verdict: bad.length ? "FAIL" : unknown.length || exReview.length ? "REVIEW" : "PASS",
    measured: `${ok}/${th.length} ${want}`,
    limit: want,
    items: [...bad, ...unknown, ...exReview],
    details: { closed_heads: th.length, not_matching: bad.length, unknown: unknown.length, existing_closed_heads: ex.length, existing_not_confirmed: exReview.length },
    ...(exReview.length
      ? { note: `${exReview.length} kept existing head(s) are not confirmed as ${want} — their zone membership is unknown; confirm whether the rule applies to them / 유지 헤드의 적용 여부를 확인하십시오` }
      : {}),
  };
}

function checkSystem(P: Record<string, unknown>, L: LayoutInput, ctx: CheckCtx): Outcome {
  const allowedRaw = (Array.isArray(P.system) ? P.system : [P.system]).map((s) => String(s));
  const allowed = allowedRaw.map((s) => canonSystem(s) ?? s.trim().toLowerCase());
  const limit = allowed.join(" | ");
  if (!L.system) return { verdict: "REVIEW", limit, note: `system is missing (${KNOWN_SYSTEMS}) / 설비 방식이 없습니다` };
  const given = canonSystem(L.system);
  if (!given)
    return { verdict: "REVIEW", measured: clipLine(L.system, 40), limit, note: `unknown system '${clipLine(L.system, 40)}' — use ${KNOWN_SYSTEMS} / 알 수 없는 설비 방식` };
  const ok = allowed.includes(given);
  const open = L.heads.filter((h) => h.type === "open").length;
  if (ok && given === "wet" && open)
    return {
      verdict: "REVIEW",
      measured: given,
      limit,
      details: { open_heads: open },
      note: `${open} open head(s) on a wet system — the open branch must stay closed until it operates; check how the rule applies / 습식 계통의 개방형 헤드는 적용 해석 확인`,
    };
  if (ok) return { verdict: "PASS", measured: given, limit };
  if (String(P.otherwise ?? "").trim().toLowerCase() === "review")
    return {
      verdict: "REVIEW",
      measured: given,
      limit,
      items: [{ system: given }],
      note: `a ${given} system is allowed only under the conditions of the rule — confirm them: ${clipLine(ctx.rule.statement ?? ctx.rule.label, 160)} / 규칙의 단서 조건을 확인하십시오`,
    };
  return { verdict: "FAIL", measured: given, limit, items: [{ system: given }] };
}

function checkZoneFlow(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const q = paramNum(P, "q_head_Lmin")!;
  const p = paramNum(P, "p_MPa");
  const NO_ZONE = "(no zone)";
  const zones = new Map<string, number>();
  const openZones = new Set(L.heads.filter((h) => h.type === "open" && h.zone).map((h) => h.zone!));
  for (const h of L.heads) if (h.zone && openZones.has(h.zone)) zones.set(h.zone, (zones.get(h.zone) ?? 0) + 1);
  // open heads without a zone: assumed to open together as one group
  const unzoned = L.heads.filter((h) => h.type === "open" && !h.zone).length;
  if (unzoned) zones.set(NO_ZONE, unzoned);
  const nGroup = Math.max(0, ...zones.values());
  const n = Math.max(nGroup, L.design_heads ?? 0);
  const flow = (n || 1) * q;
  const base = {
    measured: flow,
    limit: L.supply?.flow_Lmin ?? null,
    unit: "L/min",
    details: { q_head_Lmin: q, p_MPa: p ?? null, zones: Object.fromEntries(zones), unzoned_open_heads: unzoned, largest_zone: nGroup, design_heads: L.design_heads ?? null, heads_counted: n || 1, supply: L.supply ?? null },
  };
  const unzonedNote = unzoned ? `${unzoned} open head(s) without a zone are counted as one group opening together / 구역이 없는 개방형 헤드 ${unzoned}개를 한 그룹으로 셉니다` : "";
  const join = (...s: string[]) => s.filter(Boolean).join(" · ");
  if (!n) return { ...base, verdict: "REVIEW", note: "no zone with open heads and no design_heads — give design_heads (heads that open together) / 동시 개방 헤드 수(design_heads)가 필요합니다" };
  if (L.supply?.flow_Lmin === undefined) return { ...base, verdict: "REVIEW", note: join("supply.flow_Lmin is missing — compare the flow with the water supply / 급수 능력과 대조하십시오", unzonedNote) };
  const items: Record<string, unknown>[] = [];
  if (flow > L.supply.flow_Lmin + EPS) items.push({ issue: "flow", need_Lmin: flow, supply_Lmin: L.supply.flow_Lmin });
  if (p !== undefined && L.supply.pressure_MPa !== undefined && L.supply.pressure_MPa < p - EPS) items.push({ issue: "pressure", need_MPa: p, supply_MPa: L.supply.pressure_MPa });
  return { ...base, verdict: items.length ? "FAIL" : "PASS", items, ...(unzonedNote ? { note: unzonedNote } : {}) };
}

function ceilingObstacles(L: LayoutInput): Obstacle[] {
  return (L.obstacles ?? []).filter((o) => !o.full);
}

/** Heads strictly below the obstacle's underside inside its footprint. */
const headsBelow = (L: LayoutInput, o: Obstacle) => L.heads.filter((h) => inFootprint(h, o) && h.z !== undefined && o.z !== undefined && h.z < o.z[0] - EPS);

function checkDuct(P: Record<string, unknown>, L: LayoutInput, ctx: CheckCtx): Outcome {
  const lim = paramNum(P, "width_limit_m")!;
  if (L.obstacles === undefined) return { verdict: "REVIEW", limit: lim, unit: "m", note: "obstacles not given / 장애물 목록이 없습니다" };
  const obs = ceilingObstacles(L);
  if (!obs.length) return { verdict: "N/A", limit: lim, unit: "m", note: "no ceiling obstructions / 천장 장애물 없음" };
  const cov = ctx.coverageLimit;
  const fail: Record<string, unknown>[] = [];
  const review: Record<string, unknown>[] = [];
  let wmax = 0;
  let wide = 0;
  for (const o of obs) {
    const w = width(o);
    wmax = Math.max(wmax, w);
    if (w <= lim + EPS) continue;
    wide++;
    if (!o.z) {
      review.push({ obstacle: o.id, width_m: r3(w), issue: "z missing — cannot tell which heads are below / 높이 없음" });
      continue;
    }
    const below = headsBelow(L, o);
    const unknown = L.heads.filter((h) => inFootprint(h, o) && h.z === undefined);
    if (!below.length) {
      if (unknown.length) review.push({ obstacle: o.id, width_m: r3(w), issue: "heads without z under the obstacle / 높이 없는 헤드" });
      else fail.push({ obstacle: o.id, kind: o.kind, width_m: r3(w), issue: "no head below / 하부 헤드 없음" });
      continue;
    }
    if (cov === undefined) {
      review.push({ obstacle: o.id, width_m: r3(w), heads_below: below.length, issue: "no coverage rule checked — cannot tell whether the heads below cover its length / 길이 방향 포용 판단 불가" });
      continue;
    }
    // the centre line of the footprint along its long side must lie within the coverage limit of a head below
    const alongX = o.xb[1] - o.xb[0] >= o.xb[3] - o.xb[2];
    const t0 = alongX ? o.xb[0] : o.xb[2];
    const t1 = alongX ? o.xb[1] : o.xb[3];
    const c = alongX ? (o.xb[2] + o.xb[3]) / 2 : (o.xb[0] + o.xb[1]) / 2;
    const spans = below
      .map((h) => {
        const off = Math.abs((alongX ? h.y : h.x) - c);
        if (off > cov + EPS) return null;
        const half = Math.sqrt(Math.max(cov * cov - off * off, 0));
        const t = alongX ? h.x : h.y;
        return [t - half, t + half] as [number, number];
      })
      .filter((s): s is [number, number] => s !== null)
      .sort((a, b) => a[0] - b[0]);
    let cur = t0;
    let gap = 0;
    for (const [a, b] of spans) {
      if (a > cur + EPS) gap += Math.min(a, t1) - cur;
      cur = Math.max(cur, b);
      if (cur >= t1) break;
    }
    if (cur < t1 - EPS) gap += t1 - cur;
    if (gap > EPS)
      review.push({ obstacle: o.id, width_m: r3(w), length_m: r3(t1 - t0), heads_below: below.length, uncovered_m: r3(gap), issue: `heads below leave ${r3(gap)} m of its ${r3(t1 - t0)} m length beyond ${cov} m / 하부 헤드가 길이 방향을 다 덮지 못합니다` });
  }
  return {
    verdict: fail.length ? "FAIL" : review.length ? "REVIEW" : "PASS",
    measured: disp(wmax, lim),
    limit: lim,
    unit: "m",
    items: [...fail, ...review],
    details: { ceiling_obstacles: obs.length, wider_than_limit: wide, coverage_limit_m: cov ?? null },
  };
}

function checkObstruction(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const factor = paramNum(P, "spacing_factor")!;
  const defer = paramNum(P, "defer_wider_than_m");
  const unit = "× 폭 / × width";
  if (L.obstacles === undefined) return { verdict: "REVIEW", limit: factor, unit, note: "obstacles not given / 장애물 목록이 없습니다" };
  const obs = ceilingObstacles(L);
  if (!obs.length) return { verdict: "N/A", limit: factor, unit, note: "no ceiling obstructions / 천장 장애물 없음" };
  const fail: Record<string, unknown>[] = [];
  const review: Record<string, unknown>[] = [];
  const deferred: string[] = [];
  const headBelow: string[] = [];
  let ratioMin: number | null = null;
  for (const o of obs) {
    if (!o.z) {
      review.push({ obstacle: o.id, issue: "z missing / 높이 없음" });
      continue;
    }
    const w = width(o);
    if (defer !== undefined && w > defer + EPS) {
      deferred.push(o.id);
      continue;
    }
    // a head installed below the obstacle satisfies the rule's main clause
    if (headsBelow(L, o).length) {
      headBelow.push(o.id);
      continue;
    }
    for (const h of L.heads) {
      if (h.z !== undefined && h.z < o.z[0] - EPS) continue;
      const d = rectDist(h.x, h.y, o.xb);
      const ratio = w > EPS ? d / w : Infinity;
      if (h.z !== undefined && Number.isFinite(ratio)) ratioMin = ratioMin === null ? ratio : Math.min(ratioMin, ratio);
      if (d >= factor * w - EPS) continue;
      if (h.z === undefined) review.push({ obstacle: o.id, head: h.id, issue: "head z missing / 헤드 높이 없음" });
      else fail.push({ obstacle: o.id, head: h.id, dist_m: r3(d), width_m: r3(w), ratio: disp(ratio, factor), need_m: r3(factor * w), issue: `within ${factor}× width and not below / 폭 ${factor}배 이내, 장애물 아래 아님` });
    }
  }
  const deferNote = deferred.length ? `${deferred.length} obstacle(s) wider than ${defer} m are left to the duct rule (duct_below) / 넓은 장애물은 덕트 규칙으로 검토` : "";
  // every obstacle left to duct_below: nothing for this rule to judge
  if (deferred.length === obs.length) return { verdict: "N/A", limit: factor, unit, details: { ceiling_obstacles: obs.length, deferred_to_duct_below: deferred, defer_wider_than_m: defer }, note: deferNote };
  return {
    verdict: fail.length ? "FAIL" : review.length ? "REVIEW" : "PASS",
    measured: ratioMin === null ? null : disp(ratioMin, factor),
    limit: factor,
    unit,
    items: [...fail, ...review],
    details: { ceiling_obstacles: obs.length, deferred_to_duct_below: deferred, satisfied_by_head_below: headBelow, ...(defer !== undefined ? { defer_wider_than_m: defer } : {}) },
    ...(deferNote ? { note: deferNote } : {}),
  };
}

const CHECKS: Record<string, { params: string[]; run: (P: Record<string, unknown>, L: LayoutInput, ctx: CheckCtx) => Outcome }> = {
  coverage: { params: ["limit_m"], run: checkCoverage },
  skip_pairs: { params: ["min_spacing_m"], run: checkSkip },
  clearance: { params: ["clear_radius_m", "wall_clear_m"], run: checkClearance },
  attach: { params: ["max_m"], run: checkAttach },
  qr_heads: { params: ["head_type"], run: checkQr },
  system_type: { params: ["system"], run: checkSystem },
  zone_flow: { params: ["q_head_Lmin"], run: checkZoneFlow },
  duct_below: { params: ["width_limit_m"], run: checkDuct },
  obstruction: { params: ["spacing_factor"], run: checkObstruction },
};

const NO_COVERAGE_RULE = "(no coverage rule)";

// ── run ───────────────────────────────────────────────────────────────
export function checkLayout(g: Graph, input: LayoutInput | Record<string, unknown>): LayoutReport {
  const L = normaliseLayoutInput(input);
  const notes = [...L.notes];
  const entries = new Map<string, RuleEntry>();
  const spaces: string[] = [];
  for (const s of L.spaces) {
    let id: string;
    try {
      id = g.resolve(s, ["SpaceType", "InstallCondition"]);
    } catch (err) {
      if (L.files) {
        notes.push(`${clipLine(s, 60)}: ${oneLine((err as Error).message)} — skipped / 건너뜁니다`);
        continue;
      }
      throw err;
    }
    spaces.push(id);
  }
  if (spaces.length) {
    // rules of the given spaces and of the spaces they lie in; rules that only apply to a sub-space or condition that was
    // not listed would be checked against heads they do not govern — list that condition to include them
    const skipped: string[] = [];
    for (const r of g.rulesFor(spaces).rules) {
      if (r.scope === "child") skipped.push(`${r.id} (${r.via.join(", ")})`);
      else entries.set(r.id, r);
    }
    if (skipped.length) notes.push(`rules of sub-spaces / conditions not listed in space are not checked: ${skipped.join(", ")} — add the condition to include them / 하위 공간·조건 규칙은 그 조건을 space 에 넣어야 검토합니다`);
  }
  for (const k of L.rules) {
    const id = g.resolve(k, ["DesignRule"]);
    if (g.nodes.get(id)!.class !== "DesignRule") throw new OntologyError(`${id} is a ${g.nodes.get(id)!.class}, not a DesignRule / 설계 규칙이 아닙니다`);
    if (!entries.has(id)) entries.set(id, g.ruleEntry(id, [], "self"));
  }
  if (!entries.size)
    throw new OntologyError(
      L.spaces.length
        ? `no design rule applies to ${L.spaces.map((s) => clipLine(s, 60)).join(", ")} — check the ids with bulc_onto_rules_for / 적용되는 설계 규칙이 없습니다`
        : "give space (SPACE:… / COND:… ids) or rules (RULE:… ids) / space 나 rules 가 필요합니다",
    );
  const covLimits = [...entries.values()].filter((r) => r.check === "coverage" && num(r.params.limit_m) !== undefined).map((r) => num(r.params.limit_m)!);
  const coverageLimit = covLimits.length ? Math.min(...covLimits) : undefined;
  const userPacksOf = (packs: string[]) => packs.filter((p) => g.pack(p) && !g.pack(p)!.raw.builtin);
  const results: CheckResult[] = [];
  for (const r of entries.values()) {
    const base = {
      rule: r.id,
      label: r.label,
      check: r.check,
      severity: r.severity,
      statement: r.statement,
      basis: r.basis,
      status: r.status,
      via: r.via,
      packs: [...(r.packs ?? [])],
      user_packs: [...(r.user_packs ?? userPacksOf(r.packs ?? []))],
      ...(r.param_changes?.length ? { param_changes: r.param_changes } : {}),
    };
    const spec = r.check ? (Object.hasOwn(CHECKS, r.check) ? CHECKS[r.check] : undefined) : undefined;
    let part: Outcome;
    if (!spec) {
      part = {
        verdict: "MANUAL",
        note:
          r.check === "sim_verdict"
            ? "judge with a BULC simulation (spr_* / sim_*), then record it with bulc_onto_record_case / BULC 해석 결과로 판정"
            : "checklist item — confirm by hand / 수동 확인 항목",
      };
    } else {
      const missing = spec.params.filter((k) => r.params[k] === undefined || r.params[k] === null || (k !== "head_type" && k !== "system" && num(r.params[k]) === undefined));
      part = missing.length
        ? { verdict: "REVIEW", note: `rule ${r.id} lacks params.${missing.join(", params.")} — add them to the rule / 규칙에 검사 수치가 없습니다` }
        : spec.run(r.params, L, { rule: r, coverageLimit });
    }
    const res = { ...base, items: [], details: {}, ...part } as CheckResult;
    if (res.items.length > MAX_ITEMS) {
      res.truncated = res.items.length - MAX_ITEMS;
      res.items = res.items.slice(0, MAX_ITEMS);
    }
    results.push(res);
  }
  // an area without any coverage rule is not a covered area
  if (L.area && !results.some((r) => r.check === "coverage"))
    results.push({
      rule: NO_COVERAGE_RULE,
      label: "수평거리 규칙 없음 / no coverage rule",
      check: "coverage",
      severity: "warning",
      verdict: "REVIEW",
      items: [],
      details: {},
      note: "수평거리 규칙이 선택되지 않았습니다 — 구조 조건(COND:Fire-Resistive / COND:Other-Structure)이나 한계를 정하는 공간 유형을 주세요 / no coverage rule selected — give the construction condition or a space type that sets the limit",
      basis: [],
      via: [],
      packs: [],
      user_packs: [],
    });
  const order: Record<Verdict, number> = { FAIL: 0, REVIEW: 1, PASS: 2, "N/A": 3, MANUAL: 4 };
  const sev = (s?: string) => ({ error: 0, warning: 1, info: 2 })[s as "error"] ?? 3;
  results.sort((a, b) => order[a.verdict] - order[b.verdict] || sev(a.severity) - sev(b.severity) || (a.rule < b.rule ? -1 : 1));
  const counts = { PASS: 0, FAIL: 0, REVIEW: 0, MANUAL: 0, "N/A": 0 } as Record<Verdict, number>;
  for (const r of results) counts[r.verdict]++;
  const failedErrors = results.filter((r) => r.verdict === "FAIL" && r.severity === "error").map((r) => r.rule);
  // never PASS when no rule was machine-checked
  const verdict = failedErrors.length ? "FAIL" : counts.FAIL || counts.REVIEW || counts.PASS === 0 ? "REVIEW" : "PASS";
  const cov = results.filter((r) => r.check === "coverage" && typeof r.limit === "number");
  if (cov.length > 1) notes.push(`${cov.length} coverage rules apply — the smallest limit (${Math.min(...cov.map((c) => c.limit as number))} m) governs / 여러 수평거리 규칙 중 가장 작은 값이 우선합니다`);
  const area = L.area ? (L.area.kind === "xb" ? { xb: L.area.xb } : { polygon: L.area.pts }) : null;
  return {
    verdict,
    counts,
    failed_errors: failedErrors,
    machine_checked: counts.PASS + counts.FAIL,
    results,
    summary: {
      heads: L.heads.length,
      closed: L.heads.filter((h) => h.type === "closed").length,
      open: L.heads.filter((h) => h.type === "open").length,
      existing: L.existing.length,
      obstacles: L.obstacles ? L.obstacles.length : null,
      ceiling_m: L.ceiling_m ?? null,
      area,
      rules: results.length,
      spaces,
    },
    notes,
  };
}

const fmtVal = (v: unknown) => (v === null || v === undefined ? "-" : oneLine(typeof v === "object" ? JSON.stringify(v) : v));

export function formatLayoutReport(rep: LayoutReport): string {
  const s = rep.summary;
  const L: string[] = [
    `배치 검토 / layout check — 판정 ${rep.verdict} · 규칙 ${s.rules}개 · 헤드 ${s.heads}개(폐쇄형 ${s.closed}, 개방형 ${s.open})${s.existing ? ` + 기존 ${s.existing}` : ""} · 천장 ${fmtVal(s.ceiling_m)} m`,
    `  ${Object.entries(rep.counts)
      .filter(([, n]) => n)
      .map(([k, n]) => `${k} ${n}`)
      .join(" · ")}${s.spaces.length ? ` · 공간 ${s.spaces.join(", ")}` : ""}`,
  ];
  for (const r of rep.results) {
    // pack text (check kind, severity, status, basis) is data: one line, clipped; basis from a user pack is marked
    const basis = r.basis
      .slice(0, 2)
      .map((b) => `${oneLine(b.id)}${b.status ? ` [${nameText(b.status)}]` : ""}${b.user_packs?.length ? ` [user pack: ${b.user_packs.map(oneLine).join(", ")}]` : ""}`)
      .join(", ") || "-";
    const user = (r.user_packs ?? []).map(oneLine);
    const origin = user.length ? (r.packs.length > 1 ? ` (overlay: ${user.join(", ")})` : ` [user pack: ${user.join(", ")}]`) : "";
    const head = `${r.verdict.padEnd(6)} ${oneLine(r.rule)} (${r.check == null ? "manual" : nameText(r.check)}, ${r.severity == null ? "?" : nameText(r.severity, 12)}${r.status ? `, ${nameText(r.status)}` : ""})${origin}`;
    const changed = r.param_changes?.length ? `         ⚠ 사용자 팩이 내장 규칙 값을 바꿈 / changed by a user pack: ${paramChangeText(r.param_changes)}` : "";
    if (r.verdict === "MANUAL") {
      L.push(`${head}  ${clipLine(r.statement ?? r.label, 200)}`);
      if (changed) L.push(changed);
      continue;
    }
    const val =
      r.measured !== undefined
        ? `  측정 ${fmtVal(r.measured)}${r.unit && typeof r.measured === "number" ? ` ${r.unit}` : ""} / 한계 ${fmtVal(r.limit)}${r.unit && typeof r.limit === "number" ? ` ${r.unit}` : ""}`
        : "";
    L.push(`${head}${val}  ← ${basis}`);
    if (changed) L.push(changed);
    if (r.check === "coverage" && r.details.at)
      L.push(
        `         worst point (${(r.details.at as number[]).join(", ")}) · ${r.details.points} points · covered ${(Number(r.details.share_covered) * 100).toFixed(1)}% · bound ${fmtVal(r.details.max_bound_m)} m`,
      );
    if (r.items.length) {
      const shown = r.items.slice(0, 4).map((i) => clipLine(Object.values(i).map(fmtVal).join(" "), 160));
      const more = r.items.length - shown.length + (r.truncated ?? 0);
      L.push(`         ${shown.join(" | ")}${more > 0 ? ` … (+${more}${r.truncated ? `; ${r.truncated} not listed in structuredContent` : ""})` : ""}`);
    }
    if (r.note) L.push(`         ${clipLine(r.note, 400)}`);
  }
  for (const n of rep.notes) L.push(`note: ${clipLine(n, 600)}`);
  L.push(
    rep.verdict === "PASS"
      ? "규칙 검토 통과 — MANUAL 항목은 직접 확인하고, 수리계산·작동 해석은 BULC(spr_* / sim_*)로 하십시오 / rule check passed; confirm MANUAL items and verify with BULC."
      : rep.verdict === "FAIL"
        ? `오류 수준 위반: ${rep.failed_errors.join(", ")} — 배치를 고친 뒤 다시 검토하십시오 / fix the layout and check again.`
        : rep.machine_checked === 0 && !rep.counts.REVIEW && !rep.counts.FAIL
          ? "기계 검토된 규칙이 없습니다 — 판정 근거가 없으므로 수치 규칙(coverage 등)을 포함하거나 수동 항목을 확인하십시오 / no rule was machine-checked: include rules with machine params or confirm the MANUAL items."
          : "검토 필요 항목이 있습니다 — 입력을 보완하거나 판단 근거를 기록하십시오 / items need review: complete the input or record the judgement.",
  );
  return L.join("\n");
}
