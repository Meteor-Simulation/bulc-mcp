// Layout checker — a sprinkler head layout against the machine parameters of the applicable design rules.
//
// Every limit comes from a rule node's props.params (never from numbers in this file); a rule whose check kind is not a
// machine check, or that lacks its params, gives MANUAL or REVIEW. The only numeric constants below are engineering
// safeguards of the computation itself (sample pitch, sample budget, unit sanity, result size), each named and explained.
//
//   coverage     max distance from any point of the area to the nearest head (new, open and kept existing heads); the
//                floor is the area minus the full-height obstacles, so points inside them, and points enclosed where
//                obstacles touch (boxes sharing a face or a corner, a box against the area edge), are not floor. Sampled
//                on a grid clamped to the area edge plus the polygon vertices / edges, then bounded per grid cell (min over
//                nearby heads of the farthest cell corner; cells the obstacles cover together hold no floor) and refined
//                best first (largest bound split first) until the bound is within 0.1 mm of the largest distance found,
//                so the verdict is exact: PASS only when the bound is within the limit, FAIL only when a real point of the
//                area exceeds it, REVIEW when the two straddle the limit (numerical tolerance). Distance is measured in
//                plan, also through walls: a full-height wall inside the area with floor on both sides turns a PASS
//                into REVIEW (each enclosed room has to be checked as its own area)
//   skip_pairs   pairs of closed heads closer than min_spacing_m (new heads, and new vs kept existing heads); heads at
//                clearly different heights (more than SKIP_LEVEL_GAP_M apart, e.g. above and below a duct) are not pairs
//   clearance    every head vs full-height obstacles (columns, walls, …): wall_clear_m for walls, clear_radius_m otherwise
//   attach       mounting surface − z (surface_z of the head, else the ceiling): closed heads above max_m fail, open
//                heads need review. A head under a duct / shelf / beam of a kind in review_under_kinds, and a closed head
//                whose role is in review_roles, needs review (the exception clauses decide, not a distance)
//   qr_heads     closed heads must have the response type head_type (synonyms understood; unknown, or ESFR against QR →
//                REVIEW; kept existing heads not confirmed → REVIEW); a head known only by its RTI is quick-response
//                when the RTI is at most rti_max
//   system_type  the system must be params.system (synonyms understood); otherwise FAIL, or REVIEW with otherwise: review
//   zone_flow    N × q_head_Lmin for the largest group that opens together (every head of a zone that has open heads, the
//                open heads without a zone as one group, or design_heads) against supply.flow_Lmin and, when the rule
//                gives p_MPa, supply.pressure_MPa (missing → REVIEW)
//   duct_below   ceiling obstacles wider than width_limit_m need heads below (new or kept existing) that cover their long
//                axis (coverage limit)
//   obstruction  heads at or above an obstacle's underside must be at least spacing_factor × its width away, unless a head
//                (new or kept existing) is installed below that obstacle; obstacles wider than defer_wider_than_m are
//                left to duct_below. measured = the smallest distance / width ratio (× width), limit = spacing_factor
import fs from "node:fs";
import path from "node:path";
import { paramChangeText, type Graph, type RuleEntry } from "./graph.js";
import { clipLine, nameText, oneLine } from "./text.js";
import { ID_RE, OntologyError } from "./types.js";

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
/** Obstacles within this distance of a point (m) can hold one of its face probes (the diagonal ones reach √2 × the step). */
const PROBE_REACH_M = 2 * FACE_PROBE_M;
/** Probe directions around a point on an obstacle face: the four axes and the four diagonals (free corners of boxes). */
const PROBE_DIRS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
];
/** Probes along each long face of a wall when looking for floor on both of its sides. */
const WALL_SIDE_PROBES = 9;
/** Most horizontal bands of the polygon edge index, and most band entries it may hold (memory bound). */
const MAX_POLY_BANDS = 4096;
const MAX_POLY_BAND_ENTRIES = 4_000_000;
/**
 * Heads whose deflector heights differ by more than this (m) are on different levels for skip_pairs: the rule statement
 * leaves heads at different heights (rack tiers, above and below a duct) to other conditions. Engineering choice, not a
 * rule value: heads on one ceiling may differ by a few decimetres.
 */
const SKIP_LEVEL_GAP_M = 0.5;
/** A head farther than this (m) outside the area box is named in a note: usually a unit (mm) or origin mistake. */
const FAR_HEAD_M = 1000;
/** Largest coordinate accepted (m): beyond it a value is a unit mistake or garbage, and squares would lose all precision. */
const MAX_ABS_COORD_M = 1e8;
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
  /** Response time index ((m·s)^½) when the response type is known only by it (layout file rti_qr). */
  rti?: number;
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
  /**
   * Where the first entries of spaces come from when they were read from a file ("space_file space_types[1]"): such an
   * entry is named by that position, not by its text, unless it reads as a node id. Entries beyond the list are arguments.
   */
  spaceSources?: string[];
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
// A value that cannot be used is refused with a message that names the argument or the file position (never file
// content); a value that is not used is reported in the result. Nothing is dropped silently.
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Decimal number text ("2.5", "-1e3"); hex, binary, "Infinity" and the like are not numbers here. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const num = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string" || !DECIMAL.test(v.trim())) return undefined;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : undefined;
};
/** A value was given: not undefined, null or empty text. */
const given = (v: unknown): boolean => v !== undefined && v !== null && !(typeof v === "string" && !v.trim());
const kindOf = (v: unknown): string => (Array.isArray(v) ? "a list" : v === null ? "null" : typeof v === "object" ? "an object" : `a ${typeof v}`);
const COORD_RANGE = `±${MAX_ABS_COORD_M.toExponential().replace("e+", "e")} m`;
const outOfRange = (what: string) => new OntologyError(`${what} lies beyond ${COORD_RANGE} — check units (m) / 좌표가 범위를 벗어났습니다 — 단위를 확인하십시오`);
/** Text for comparing names: case, spaces and punctuation ignored. */
const key = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\s_\-·./()]+/g, "");

/** An optional number: absent (undefined, null, "") gives undefined; anything else must be a number of the kind asked. */
function optNum(v: unknown, what: string, kind: "coord" | "nonneg" | "any" = "any"): number | undefined {
  if (!given(v)) return undefined;
  const n = num(v);
  if (n === undefined) throw new OntologyError(`${what} must be a number${kind === "coord" ? " in m" : ""}, not ${kindOf(v)} / ${what} 는 숫자여야 합니다`);
  if (kind === "coord" && Math.abs(n) > MAX_ABS_COORD_M) throw outOfRange(what);
  if (kind === "nonneg" && n < 0) throw new OntologyError(`${what} must not be negative / ${what} 는 음수일 수 없습니다`);
  return n;
}

/** [x1, x2, y1, y2] in m; an FDS XB [x1, x2, y1, y2, z1, z2] is accepted (the z pair is returned apart). */
function quadZ(v: unknown, what: string): { xb: [number, number, number, number]; z?: [number, number] } {
  if (!Array.isArray(v) || (v.length !== 4 && v.length !== 6))
    throw new OntologyError(`${what}: xb must be [x1, x2, y1, y2] in m (or an FDS XB with z1, z2) / xb 는 [x1,x2,y1,y2] 입니다`);
  const a = v.map(num);
  if (a.some((x) => x === undefined)) throw new OntologyError(`${what}: xb must hold numbers / xb 는 숫자여야 합니다`);
  if ((a as number[]).some((x) => Math.abs(x) > MAX_ABS_COORD_M)) throw outOfRange(`${what}: xb`);
  const [x1, x2, y1, y2, z1, z2] = a as number[];
  if (x1 > x2 || y1 > y2) throw new OntologyError(`${what}: xb must be [x1, x2, y1, y2] with min before max / 최솟값이 먼저 와야 합니다`);
  return { xb: [x1, x2, y1, y2], ...(a.length === 6 ? { z: [Math.min(z1, z2), Math.max(z1, z2)] as [number, number] } : {}) };
}
const quad = (v: unknown, what: string) => quadZ(v, what).xb;

const ROLE_CLOSED = new Set(["main", "closed"]);
const ROLE_OPEN = new Set(["dep", "dependent", "open"]);

/** Heads parsed without a type or role (treated as closed) — reported once, not per head. */
interface ParseLog {
  untyped: string[];
}

/** An optional text field of an input object: absent gives undefined, anything but text is refused. */
function optText(raw: Record<string, unknown>, k: string, at: string): string | undefined {
  const v = raw[k];
  if (!given(v)) return undefined;
  if (typeof v !== "string") throw new OntologyError(`${at}.${k} must be text, not ${kindOf(v)} / ${k} 는 문자열이어야 합니다`);
  return v.trim();
}

/** An id or zone name: text or a number. */
function optName(raw: Record<string, unknown>, k: string, at: string): string | undefined {
  const v = raw[k];
  if (!given(v)) return undefined;
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  throw new OntologyError(`${at}.${k} must be text or a number, not ${kindOf(v)} / ${k} 형식 오류`);
}

function parseHead(raw: unknown, i: number, log: ParseLog, allClosed = false, what = "heads"): Head {
  const at = `${what}[${i}]`;
  if (!isObj(raw)) throw new OntologyError(`${at} must be an object {id, x, y, z?, type?} / 헤드 형식 오류`);
  const x = num(raw.x);
  const y = num(raw.y);
  if (x === undefined || y === undefined) throw new OntologyError(`${at} needs numeric x and y in m / 헤드 좌표가 필요합니다`);
  if (Math.abs(x) > MAX_ABS_COORD_M || Math.abs(y) > MAX_ABS_COORD_M) throw outOfRange(`${at} x, y`);
  const id = optName(raw, "id", at) ?? `H${i + 1}`;
  const role = optText(raw, "role", at)?.toLowerCase() || undefined;
  const t = allClosed ? undefined : optText(raw, "type", at)?.toLowerCase();
  let type: "closed" | "open";
  let typeGiven = true;
  if (allClosed) type = "closed";
  else if (t === "closed" || t === "open") type = t;
  else if (t !== undefined) throw new OntologyError(`${at}.type must be "closed" or "open" / type 은 closed 또는 open`);
  else if (role && ROLE_OPEN.has(role)) {
    type = "open";
    typeGiven = false;
  } else {
    type = "closed";
    typeGiven = false;
    if (!role || !ROLE_CLOSED.has(role)) log.untyped.push(id);
  }
  const z = optNum(raw.z, `${at}.z`, "coord");
  const sz = optNum(raw.surface_z, `${at}.surface_z`, "coord");
  const k = optNum(raw.k, `${at}.k`, "nonneg");
  const response = optText(raw, "response", at);
  const zone = optName(raw, "zone", at);
  return {
    id,
    x,
    y,
    ...(z !== undefined ? { z } : {}),
    ...(sz !== undefined ? { surface_z: sz } : {}),
    type,
    typeGiven,
    ...(response ? { response } : {}),
    ...(k !== undefined ? { k } : {}),
    ...(zone ? { zone } : {}),
    ...(role ? { role } : {}),
  };
}

/** Refuses two heads with one id (new heads, and new against kept existing heads): items name heads by id. */
function uniqueIds(groups: [Head[], string][], fromFile: boolean): void {
  const seen = new Map<string, string>();
  for (const [list, what] of groups)
    list.forEach((h, i) => {
      const at = `${what}[${i}]`;
      const prev = seen.get(h.id);
      if (prev !== undefined)
        throw new OntologyError(`${at} has the same id as ${prev}${fromFile ? "" : ` ('${clipLine(h.id, 40)}')`} — give every head its own id / 헤드 id 가 중복됩니다`);
      seen.set(h.id, at);
    });
}

function untypedNote(log: ParseLog): string | null {
  const n = log.untyped.length;
  if (!n) return null;
  const ids = log.untyped.slice(0, NOTE_IDS).map((s) => clipLine(s, 40));
  return `${n} head(s) without type or role — treated as closed: ${ids.join(", ")}${n > NOTE_IDS ? ", …" : ""} / type·role 이 없는 헤드 ${n}개는 폐쇄형으로 봅니다`;
}

/** Obstacle kinds and the words understood for them (plurals and Korean where the meaning is certain). */
const OBSTACLE_KINDS: Record<string, string[]> = {
  column: ["column", "columns", "pillar", "pillars", "기둥"],
  wall: ["wall", "walls", "벽"],
  duct: ["duct", "ducts", "덕트"],
  shelf: ["shelf", "shelves", "선반"],
  beam: ["beam", "beams", "보"],
  pipe: ["pipe", "pipes", "배관"],
  light: ["light", "lights", "조명", "조명기구"],
};
const OBSTACLE_KIND = new Map<string, string>();
for (const [kind, words] of Object.entries(OBSTACLE_KINDS)) for (const w of words) OBSTACLE_KIND.set(key(w), kind);
const KNOWN_KINDS = `${Object.keys(OBSTACLE_KINDS).join(", ")} (기둥, 벽, 덕트, 선반, 보, 배관, 조명 and plurals understood)`;

function parseObstacle(raw: unknown, i: number, ceiling: number | undefined, what = "obstacles"): Obstacle {
  const at = `${what}[${i}]`;
  if (!isObj(raw)) throw new OntologyError(`${at} must be an object {kind, xb, z?} / 장애물 형식 오류`);
  if (!given(raw.kind)) throw new OntologyError(`${at} needs kind: ${KNOWN_KINDS} / 장애물 kind 가 필요합니다`);
  // an unknown kind is refused, not guessed: whether it reaches the floor decides the coverage and clearance checks
  const kind = typeof raw.kind === "string" ? OBSTACLE_KIND.get(key(raw.kind.trim())) : undefined;
  if (!kind) throw new OntologyError(`${at}.kind is not a known obstacle kind — use ${KNOWN_KINDS} / 알 수 없는 장애물 종류입니다`);
  const q = quadZ(raw.xb, at);
  let z: [number, number] | undefined;
  if (given(raw.z)) {
    if (!Array.isArray(raw.z) || raw.z.length !== 2 || num(raw.z[0]) === undefined || num(raw.z[1]) === undefined)
      throw new OntologyError(`${at}.z must be [z1, z2] in m / z 는 [z1, z2] 입니다`);
    const [z1, z2] = [num(raw.z[0])!, num(raw.z[1])!];
    if (Math.abs(z1) > MAX_ABS_COORD_M || Math.abs(z2) > MAX_ABS_COORD_M) throw outOfRange(`${at}.z`);
    z = [Math.min(z1, z2), Math.max(z1, z2)];
    if (q.z && (Math.abs(q.z[0] - z[0]) > EPS || Math.abs(q.z[1] - z[1]) > EPS)) throw new OntologyError(`${at}: z and the z pair of xb differ — give one / z 가 서로 다릅니다`);
  } else z = q.z;
  const width = optNum(raw.width_m, `${at}.width_m`, "nonneg");
  const full = kind === "column" || kind === "wall" || (z !== undefined && ceiling !== undefined && z[0] <= 1e-3 && z[1] >= ceiling - 1e-3);
  return { id: optName(raw, "id", at) || `${kind}${i + 1}`, kind, xb: q.xb, ...(z ? { z } : {}), ...(width !== undefined ? { width_m: width } : {}), full };
}

/** An area box of positive size. */
function xbArea(xb: [number, number, number, number], what: string): Area {
  if (!(xb[1] - xb[0] > 0 && xb[3] - xb[2] > 0)) throw new OntologyError(`${what} has zero size — give x1 < x2 and y1 < y2 / 영역의 크기가 0 입니다`);
  return { kind: "xb", xb };
}

const AREA_FORM = "area must be {xb: [x1,x2,y1,y2]} or {polygon: [[x,y], …]} / area 형식 오류";

/** The area is checked in plan: a z pair of an FDS XB, or a third number of polygon points, is said not to be used. */
const PLAN_ONLY = "the coverage check works in plan / 수평 투영으로 검토합니다";

function xbAreaOf(v: unknown, notes: string[]): Area {
  const q = quadZ(v, "area");
  if (q.z) notes.push(`area xb z1, z2 not used — ${PLAN_ONLY}`);
  return xbArea(q.xb, "area");
}

function parseArea(raw: unknown, notes: string[]): Area | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) return xbAreaOf(raw, notes);
  if (!isObj(raw)) throw new OntologyError(AREA_FORM);
  if (raw.xb !== undefined && raw.polygon !== undefined) throw new OntologyError("area: give xb or polygon, not both / xb 와 polygon 중 하나만 주십시오");
  const extra = unusedKeys([raw], new Set(["xb", "polygon"]), "area key(s)", "area takes xb or polygon");
  if (extra) notes.push(extra);
  if (raw.xb !== undefined) return xbAreaOf(raw.xb, notes);
  if (Array.isArray(raw.polygon)) {
    let more = 0;
    const pts = raw.polygon.map((p, i) => {
      if (!Array.isArray(p) || num(p[0]) === undefined || num(p[1]) === undefined) throw new OntologyError(`area.polygon[${i}] must be [x, y] / 다각형 점 형식 오류`);
      const xy: [number, number] = [num(p[0])!, num(p[1])!];
      if (Math.abs(xy[0]) > MAX_ABS_COORD_M || Math.abs(xy[1]) > MAX_ABS_COORD_M) throw outOfRange(`area.polygon[${i}]`);
      if (p.length > 2) more++;
      return xy;
    });
    if (more) notes.push(`${more} area.polygon point(s) carry more than [x, y]; the rest is not used — ${PLAN_ONLY}`);
    // a closing point equal to the first is redundant
    if (pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
    if (pts.length < 3) throw new OntologyError("area.polygon needs at least 3 points / 다각형은 점 3개 이상");
    // all points on one line: no floor to cover
    const box = polyBox(pts);
    const scale = Math.max(box[1] - box[0], box[3] - box[2]);
    let fan = 0;
    for (let k = 1; k + 1 < pts.length; k++)
      fan += Math.abs((pts[k][0] - pts[0][0]) * (pts[k + 1][1] - pts[0][1]) - (pts[k][1] - pts[0][1]) * (pts[k + 1][0] - pts[0][0]));
    if (!(scale > 0) || !(fan > 1e-12 * scale * scale)) throw new OntologyError("area.polygon has no area (its points lie on one line) / 다각형의 넓이가 0 입니다");
    return { kind: "polygon", pts };
  }
  throw new OntologyError(AREA_FORM);
}

function parseDesignHeads(v: unknown, what: string): number | undefined {
  if (!given(v)) return undefined;
  const n = num(v);
  if (n === undefined || !Number.isInteger(n) || n < 1)
    throw new OntologyError(`${what}design_heads must be a positive whole number (heads that open together) / design_heads 는 양의 정수입니다`);
  return n;
}

const SUPPLY_KEYS = new Set(["flow_Lmin", "q_Lmin", "pressure_MPa", "p_MPa"]);

/** Water supply {flow_Lmin, pressure_MPa} (q_Lmin, p_MPa understood); strict: other keys are refused (tool argument). */
function parseSupply(v: unknown, what: string, strict: boolean): LayoutInput["supply"] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new OntologyError(`${what} must be an object {flow_Lmin, pressure_MPa}, not ${kindOf(v)} / ${what} 형식 오류`);
  if (strict) {
    const extra = Object.keys(v).filter((k) => !SUPPLY_KEYS.has(k));
    if (extra.length)
      throw new OntologyError(`${what} has unknown key(s) ${extra.slice(0, NOTE_IDS).map((k) => clipLine(k, 30)).join(", ")} — use flow_Lmin (L/min) and pressure_MPa (MPa) / 알 수 없는 키입니다`);
  }
  const f = optNum(v.flow_Lmin ?? v.q_Lmin, `${what}.flow_Lmin`, "nonneg");
  const p = optNum(v.pressure_MPa ?? v.p_MPa, `${what}.pressure_MPa`, "nonneg");
  return { ...(f !== undefined ? { flow_Lmin: f } : {}), ...(p !== undefined ? { pressure_MPa: p } : {}) };
}

/** A list of ids: a list of text (numbers allowed) or one comma-separated text; anything else is refused. */
function idList(v: unknown, what: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === "string")
    return v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || (typeof x === "number" && Number.isFinite(x))))
    return v.map((x) => String(x).trim()).filter(Boolean);
  throw new OntologyError(`${what} must be a list of ids (text), not ${Array.isArray(v) ? "a list with other values" : kindOf(v)} / ${what} 는 id 목록이어야 합니다`);
}

/** One note naming the keys of the given objects that the check does not read (with how many objects carry each). */
function unusedKeys(list: unknown[], known: Set<string>, what: string, hint: string): string | null {
  const count = new Map<string, number>();
  for (const o of list) if (isObj(o)) for (const k of Object.keys(o)) if (!known.has(k)) count.set(k, (count.get(k) ?? 0) + 1);
  if (!count.size) return null;
  const names = [...count].slice(0, NOTE_IDS).map(([k, n]) => `${clipLine(k, 30)}${list.length > 1 ? ` (${n})` : ""}`);
  return `${what} not used: ${names.join(", ")}${count.size > NOTE_IDS ? ", …" : ""} — ${hint} / 쓰지 않은 키가 있습니다`;
}

export const LAYOUT_ARGS = ["space", "rules", "area", "heads", "obstacles", "ceiling_m", "system", "supply", "design_heads", "space_file", "layout_file"];
const HEAD_KEYS = new Set(["id", "x", "y", "z", "surface_z", "type", "response", "k", "zone", "role"]);
const OBSTACLE_KEYS = new Set(["id", "kind", "xb", "z", "width_m"]);

/** Tool arguments → layout input. */
export function layoutFromArgs(args: Record<string, unknown>): LayoutInput {
  const notes: string[] = [];
  const log: ParseLog = { untyped: [] };
  const ceiling = optNum(args.ceiling_m, "ceiling_m", "coord");
  if (!Array.isArray(args.heads)) throw new OntologyError("heads must be a list [{id, x, y, z?, type?, response?, zone?}] / heads 목록이 필요합니다");
  const heads = args.heads.map((h, i) => parseHead(h, i, log));
  uniqueIds([[heads, "heads"]], false);
  let obstacles: Obstacle[] | undefined;
  if (args.obstacles !== undefined && args.obstacles !== null) {
    if (!Array.isArray(args.obstacles)) throw new OntologyError("obstacles must be a list / obstacles 는 목록이어야 합니다");
    obstacles = args.obstacles.map((o, i) => parseObstacle(o, i, ceiling));
  }
  if (given(args.system) && typeof args.system !== "string") throw new OntologyError(`system must be text (${KNOWN_SYSTEMS}), not ${kindOf(args.system)} / system 은 문자열이어야 합니다`);
  const supply = parseSupply(args.supply, "supply", true);
  const dh = parseDesignHeads(args.design_heads, "");
  const area = parseArea(args.area, notes);
  const un = untypedNote(log);
  if (un) notes.push(un);
  const unknownArgs = unusedKeys([args], new Set(LAYOUT_ARGS), "argument(s)", `accepted: ${LAYOUT_ARGS.join(", ")}`);
  if (unknownArgs) notes.push(unknownArgs);
  const headKeys = unusedKeys(args.heads, HEAD_KEYS, "head key(s)", `a head takes ${[...HEAD_KEYS].join(", ")}`);
  if (headKeys) notes.push(headKeys);
  const obstacleKeys = unusedKeys(Array.isArray(args.obstacles) ? args.obstacles : [], OBSTACLE_KEYS, "obstacle key(s)", `an obstacle takes ${[...OBSTACLE_KEYS].join(", ")}`);
  if (obstacleKeys) notes.push(obstacleKeys);
  return {
    area,
    heads,
    existing: [],
    ...(obstacles ? { obstacles } : {}),
    ...(ceiling !== undefined ? { ceiling_m: ceiling } : {}),
    ...(typeof args.system === "string" && args.system.trim() ? { system: args.system.trim() } : {}),
    ...(supply ? { supply } : {}),
    ...(dh !== undefined ? { design_heads: dh } : {}),
    spaces: idList(args.space, "space"),
    rules: idList(args.rules, "rules"),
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
 * rti_qr: the RTI of the closed heads (quick-response when at most the rule's rti_max) or a response type (QR, SR, ESFR).
 * Errors name the file and the position of a value, never the value (the file may not be what the user thinks it is).
 */
export function layoutFromFiles(spaceFile: string, layoutFile: string): LayoutInput {
  const sp = readJson(spaceFile, "space_file");
  const lay = readJson(layoutFile, "layout_file");
  const notes: string[] = [];
  const log: ParseLog = { untyped: [] };
  const ceiling = optNum(sp.ceiling_m, "space_file ceiling_m", "coord");
  const ev = isObj(sp.ev_zone) ? sp.ev_zone.xb : undefined;
  const region = ev ?? sp.domain_xb;
  const areaWhat = ev !== undefined ? "space_file ev_zone" : "space_file domain_xb";
  const area: Area | undefined = given(region) ? xbArea(quad(region, areaWhat), areaWhat) : undefined;
  const obstacles: Obstacle[] = [];
  let ductDefault = 0;
  const add = (list: unknown, kind: string | null, what: string) => {
    if (!given(list)) return;
    if (!Array.isArray(list)) throw new OntologyError(`space_file ${what} must be a list / 목록이어야 합니다`);
    list.forEach((o, i) => {
      if (!isObj(o)) throw new OntologyError(`space_file ${what}[${i}] must be an object / 형식 오류`);
      if (!kind && !given(o.kind)) ductDefault++;
      obstacles.push(parseObstacle({ ...o, kind: kind ?? (given(o.kind) ? o.kind : "duct") }, i, ceiling, `space_file ${what}`));
    });
  };
  add(sp.columns, "column", "columns");
  add(sp.walls, "wall", "walls");
  add(sp.ceiling_obstructions, null, "ceiling_obstructions");
  if (ductDefault) notes.push(`${ductDefault} ceiling obstruction(s) of the space file without kind are taken as ducts / kind 가 없는 천장 장애물은 덕트로 봅니다`);
  const mode = typeof lay.mode === "string" ? lay.mode : undefined;
  if (!Array.isArray(lay.heads)) throw new OntologyError("layout_file needs heads: [{id, x, y, z, role, zone}] / heads 가 필요합니다");
  const heads = lay.heads.map((h, i) => parseHead(h, i, log, mode === "closed", "layout_file heads"));
  if (mode === "closed") notes.push("layout mode 'closed': every head is treated as a closed head / 모든 헤드를 폐쇄형으로 봅니다");
  // response type of the closed heads: head_type, else rti_qr (an RTI number, or a response type)
  let response: string | undefined;
  let rti: number | undefined;
  if (given(lay.head_type)) {
    if (typeof lay.head_type !== "string") throw new OntologyError("layout_file head_type must be text (QR, SR, ESFR) / head_type 형식 오류");
    response = lay.head_type.trim();
  }
  if (Object.hasOwn(lay, "rti_qr")) {
    const v = lay.rti_qr;
    const n = typeof v === "number" || typeof v === "string" ? num(v) : undefined;
    const c = typeof v === "string" ? canonResponse(v) : undefined;
    if (response) notes.push("layout_file gives head_type and rti_qr — head_type is used / head_type 을 씁니다");
    else if (n !== undefined && n >= 0) rti = n;
    else if (c) response = c;
    else
      notes.push(
        "layout_file rti_qr is neither an RTI number nor a response type (QR, SR, ESFR) — the heads are not taken as quick-response; give the RTI or head_type / rti_qr 값을 쓸 수 없어 조기반응형으로 보지 않습니다",
      );
  }
  for (const h of heads)
    if (h.type === "closed" && !h.response && h.rti === undefined) {
      if (response) h.response = response;
      else if (rti !== undefined) h.rti = rti;
    }
  if (given(sp.existing_heads) && !Array.isArray(sp.existing_heads)) throw new OntologyError("space_file existing_heads must be a list / 목록이어야 합니다");
  const existing: Head[] = [];
  (Array.isArray(sp.existing_heads) ? sp.existing_heads : []).forEach((h, i) => {
    if (isObj(h) && h.keep === true) existing.push(parseHead({ ...h, type: "closed" }, i, log, false, "space_file existing_heads"));
  });
  uniqueIds(
    [
      [heads, "layout_file heads"],
      [existing, "space_file existing_heads (kept)"],
    ],
    true,
  );
  if (existing.length)
    notes.push(
      `${existing.length} kept existing head(s) of the space file count for coverage, skip_pairs and as heads below ducts / obstacles, and are reviewed for the response type / 유지하는 기존 헤드는 수평거리·스키핑·장애물 하부 헤드 검토에 넣고 반응 특성은 검토 대상입니다`,
    );
  const supply = parseSupply(sp.water_supply, "space_file water_supply", false);
  const dh = parseDesignHeads(lay.design_heads, "layout_file ");
  if (given(sp.sprinkler_system) && typeof sp.sprinkler_system !== "string") throw new OntologyError("space_file sprinkler_system must be text / 설비 방식 형식 오류");
  const un = untypedNote(log);
  if (un) notes.push(un);
  // file entries are named by their position (their text is echoed only when it reads as a node id)
  const spaces: string[] = [];
  const spaceSources: string[] = [];
  for (const field of ["space_types", "conditions"]) {
    const v = sp[field];
    if (!given(v)) continue;
    const list = typeof v === "string" ? v.split(",") : v;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string" || (typeof x === "number" && Number.isFinite(x))))
      throw new OntologyError(`space_file ${field} must be a list of ids (text) / id 목록이어야 합니다`);
    list.forEach((x, i) => {
      const s = String(x).trim();
      if (!s) return;
      spaces.push(s);
      spaceSources.push(`space_file ${field}[${i}]`);
    });
  }
  return {
    area,
    heads,
    existing,
    obstacles,
    ...(ceiling !== undefined ? { ceiling_m: ceiling } : {}),
    ...(typeof sp.sprinkler_system === "string" && sp.sprinkler_system.trim() ? { system: sp.sprinkler_system.trim() } : {}),
    ...(supply ? { supply } : {}),
    ...(dh !== undefined ? { design_heads: dh } : {}),
    spaces,
    spaceSources,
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

function polyBox(pts: [number, number][]): [number, number, number, number] {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const [x, y] of pts) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, x1, y0, y1];
}

/** Tolerance of the on-edge test (m): a point this close to an edge line, within the edge's box, is on the edge. */
const EDGE_TOL = 1e-9;

/**
 * Polygon edges by horizontal band. A point test only looks at the edges of its band — every edge whose y-range (with
 * the on-edge tolerance) can contain the point is registered there — so it gives exactly the answer of a test over all
 * edges (even-odd rule; a point on an edge counts as inside), at the cost of the few edges near that height.
 */
class PolyIndex {
  private readonly ex0: Float64Array;
  private readonly ey0: Float64Array;
  private readonly ex1: Float64Array;
  private readonly ey1: Float64Array;
  private readonly y0: number;
  private readonly bh: number;
  private readonly nb: number;
  private readonly start: Int32Array;
  private readonly items: Int32Array;

  constructor(pts: [number, number][]) {
    const n = pts.length;
    // edge e runs from the previous point to point e
    this.ex0 = new Float64Array(n);
    this.ey0 = new Float64Array(n);
    this.ex1 = new Float64Array(n);
    this.ey1 = new Float64Array(n);
    let span = 0;
    for (let e = 0; e < n; e++) {
      const [xj, yj] = pts[e === 0 ? n - 1 : e - 1];
      const [xi, yi] = pts[e];
      this.ex0[e] = xj;
      this.ey0[e] = yj;
      this.ex1[e] = xi;
      this.ey1[e] = yi;
      span += Math.abs(yi - yj);
    }
    const box = polyBox(pts);
    const H = box[3] - box[2];
    // entries ≈ n + nb × span / H: keep them within the memory bound
    let nb = Math.max(1, Math.min(MAX_POLY_BANDS, n));
    if (H > 0 && span > 0) nb = Math.max(1, Math.min(nb, Math.floor(((MAX_POLY_BAND_ENTRIES - 2 * n) * H) / span)));
    if (!(H > 0)) nb = 1;
    this.nb = nb;
    this.y0 = box[2];
    this.bh = H > 0 ? H / nb : 1;
    const count = new Int32Array(nb + 1);
    const each = (fn: (e: number, b: number) => void) => {
      for (let e = 0; e < n; e++) {
        const lo = this.band(Math.min(this.ey0[e], this.ey1[e]) - 2 * EDGE_TOL);
        const hi = this.band(Math.max(this.ey0[e], this.ey1[e]) + 2 * EDGE_TOL);
        for (let b = lo; b <= hi; b++) fn(e, b);
      }
    };
    each((_e, b) => count[b + 1]++);
    for (let b = 1; b <= nb; b++) count[b] += count[b - 1];
    this.start = Int32Array.from(count);
    this.items = new Int32Array(count[nb]);
    const fill = Int32Array.from(count);
    each((e, b) => {
      this.items[fill[b]++] = e;
    });
  }

  private band(y: number): number {
    return Math.min(this.nb - 1, Math.max(0, Math.floor((y - this.y0) / this.bh)));
  }

  /** Inside or on the boundary (even-odd rule). */
  contains(x: number, y: number): boolean {
    const b = this.band(y);
    let inside = false;
    for (let t = this.start[b]; t < this.start[b + 1]; t++) {
      const e = this.items[t];
      const xi = this.ex1[e];
      const yi = this.ey1[e];
      const xj = this.ex0[e];
      const yj = this.ey0[e];
      // on an edge counts as inside
      const cross = (x - xi) * (yj - yi) - (y - yi) * (xj - xi);
      if (
        Math.abs(cross) < EDGE_TOL &&
        x >= Math.min(xi, xj) - EDGE_TOL &&
        x <= Math.max(xi, xj) + EDGE_TOL &&
        y >= Math.min(yi, yj) - EDGE_TOL &&
        y <= Math.max(yi, yj) + EDGE_TOL
      )
        return true;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  /** The closed rectangle [x0,x1]×[y0,y1] and the closed polygon share a point. */
  touchesRect(x0: number, x1: number, y0: number, y1: number): boolean {
    if (this.contains(x0, y0) || this.contains(x1, y0) || this.contains(x0, y1) || this.contains(x1, y1)) return true;
    const b0 = this.band(y0 - 2 * EDGE_TOL);
    const b1 = this.band(y1 + 2 * EDGE_TOL);
    for (let b = b0; b <= b1; b++)
      for (let t = this.start[b]; t < this.start[b + 1]; t++) {
        const e = this.items[t];
        const ax = this.ex0[e];
        const ay = this.ey0[e];
        const bx = this.ex1[e];
        const by = this.ey1[e];
        if (bx >= x0 - EPS && bx <= x1 + EPS && by >= y0 - EPS && by <= y1 + EPS) return true;
        if (
          segmentsIntersect(ax, ay, bx, by, x0, y0, x1, y0) ||
          segmentsIntersect(ax, ay, bx, by, x1, y0, x1, y1) ||
          segmentsIntersect(ax, ay, bx, by, x1, y1, x0, y1) ||
          segmentsIntersect(ax, ay, bx, by, x0, y1, x0, y0)
        )
          return true;
      }
    return false;
  }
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

type Rect = [number, number, number, number];

/** Strictly inside the rectangle (its faces may be reachable floor). */
const strictlyIn = (x: number, y: number, r: Rect) => r[0] + EPS < x && x < r[1] - EPS && r[2] + EPS < y && y < r[3] - EPS;
/** In the closed rectangle (faces included, within EPS). */
const inClosed = (x: number, y: number, r: Rect) => x >= r[0] - EPS && x <= r[1] + EPS && y >= r[2] - EPS && y <= r[3] + EPS;

/**
 * What the given closed rectangles leave of the rectangle [x0,x1]×[y0,y1]: pieces of positive size (wider and taller
 * than EPS). An empty list means the obstacles cover it together — boxes that share a face or a corner included.
 */
function uncovered(x0: number, x1: number, y0: number, y1: number, obs: readonly Rect[]): Rect[] {
  let frags: Rect[] = [[x0, x1, y0, y1]];
  for (const r of obs) {
    if (r[0] >= x1 - EPS || r[1] <= x0 + EPS || r[2] >= y1 - EPS || r[3] <= y0 + EPS) continue;
    const next: Rect[] = [];
    for (const f of frags) {
      if (r[0] >= f[1] - EPS || r[1] <= f[0] + EPS || r[2] >= f[3] - EPS || r[3] <= f[2] + EPS) {
        next.push(f);
        continue;
      }
      if (f[0] < r[0] - EPS) next.push([f[0], r[0], f[2], f[3]]);
      if (f[1] > r[1] + EPS) next.push([r[1], f[1], f[2], f[3]]);
      const xa = Math.max(f[0], r[0]);
      const xb = Math.min(f[1], r[1]);
      if (f[2] < r[2] - EPS) next.push([xa, xb, f[2], r[2]]);
      if (f[3] > r[3] + EPS) next.push([xa, xb, r[3], f[3]]);
    }
    frags = next;
    if (!frags.length) break;
  }
  return frags;
}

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
  // up to 10 decimals: a value that differs from the limit by more than EPS (1e-9) never prints as the limit
  if (typeof lim === "number") while (d < 10 && s === lim && Math.abs(v - lim) > EPS) s = Number(v.toFixed(++d));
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
  return a.kind === "xb" ? a.xb : polyBox(a.pts);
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
  // A head farther from the area box than some head's farthest box corner is never the nearest head of a point of the
  // area: leaving it out changes no distance, and keeps a stray head (or a whole floor of heads) from slowing the search.
  let reach = Infinity;
  for (const h of all) {
    const fx = Math.max(Math.abs(h.x - box[0]), Math.abs(h.x - box[1]));
    const fy = Math.max(Math.abs(h.y - box[2]), Math.abs(h.y - box[3]));
    reach = Math.min(reach, Math.hypot(fx, fy));
  }
  const idx = new HeadIndex(all.filter((h) => rectDist(h.x, h.y, box) <= reach + EPS));
  const full: Rect[] = (L.obstacles ?? []).filter((o) => o.full).map((o) => o.xb);
  const poly = area.kind === "polygon" ? area.pts : null;
  const pidx = poly ? new PolyIndex(poly) : null;
  const inArea = (x: number, y: number) => (pidx ? pidx.contains(x, y) : box[0] - EPS <= x && x <= box[1] + EPS && box[2] - EPS <= y && y <= box[3] + EPS);
  /** Floor just off a face: in the area and in no full-height obstacle (faces included). */
  const floorAt = (x: number, y: number, obs: readonly Rect[]) => inArea(x, y) && !obs.some((r) => inClosed(x, y, r));
  /**
   * Floor point (or a limit of floor points): not inside a full-height obstacle; a point on an obstacle face counts only
   * when floor lies right beside it in one of eight directions. So a wall standing on the area edge hides its whole strip
   * while its inner face stays reachable, and a point where boxes meet (a shared face, a common corner, a box against
   * the area edge) is not floor. obs must hold every obstacle within PROBE_REACH_M of the point.
   */
  const freeAmong = (x: number, y: number, obs: readonly Rect[]) => {
    let touch = false;
    for (const r of obs) {
      if (!inClosed(x, y, r)) continue;
      if (strictlyIn(x, y, r)) return false;
      touch = true;
    }
    if (!touch) return true;
    for (const [dx, dy] of PROBE_DIRS) if (floorAt(x + dx * FACE_PROBE_M, y + dy * FACE_PROBE_M, obs)) return true;
    return false;
  };
  const free = (x: number, y: number) => freeAmong(x, y, full);
  /** The cell holds no floor: the obstacles cover it together, or what they leave lies outside the polygon. */
  const cellOut = (x0: number, x1: number, y0: number, y1: number) => {
    const rest = uncovered(x0, x1, y0, y1, full);
    return !rest.length || (pidx !== null && !rest.some((f) => pidx.touchesRect(f[0], f[1], f[2], f[3])));
  };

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
    const rowFull = full.filter((r) => r[2] - PROBE_REACH_M <= y && y <= r[3] + PROBE_REACH_M);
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
    // obstacles that overlap the row with positive height: the cells they cover, alone or together, hold no floor
    const rowObs = full.filter((r) => r[2] < cy1 - EPS && r[3] > cy0 + EPS);
    for (let i = 0; i <= Math.max(nx - 1, 0); i++) {
      const i1 = Math.min(i + 1, nx);
      const cx0 = xs[i];
      const cx1 = xs[i1];
      const k00 = j * stride + i;
      const k10 = j * stride + i1;
      const k01 = j1 * stride + i;
      const k11 = j1 * stride + i1;
      if (poly && !(nodeA[k00] || nodeA[k10] || nodeA[k01] || nodeA[k11]) && !edgeCells!.has(j * (nx + 2) + i)) continue;
      if (rowObs.length && rowObs.some((r) => r[0] < cx1 - EPS && r[1] > cx0 + EPS) && !uncovered(cx0, cx1, cy0, cy1, rowObs).length) continue;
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
  const bounded: Verdict = M > lim + EPS ? "FAIL" : U <= lim + EPS ? "PASS" : "REVIEW";
  if (bounded === "REVIEW") {
    const why = exhausted
      ? ` (refinement stopped after ${spent.toLocaleString("en")} extra samples)`
      : capped
        ? ` (only the ${(CAND_CAP / 2).toLocaleString("en")} grid cells with the largest bounds were refined)`
        : "";
    notes.push(
      `the largest distance found is ${disp(M, lim)} m but the cell bound allows up to ${Ushow} m${why} — within numerical tolerance of the limit ${lim} m; check by hand / 한계값과 수치 허용오차 안에서 겹칩니다 — 직접 확인하십시오`,
    );
  }
  else if (coarsened && bounded === "PASS") notes.push("the cell bound holds on the coarser grid / 넓힌 격자에서도 상한이 한계 이내입니다");
  // Distance is measured in plan, through walls too. The check cannot know which heads serve which room, so a wall that
  // divides the floor (floor on both of its long sides) makes a PASS a REVIEW; a FAIL stays a FAIL.
  const walls = bounded === "FAIL" ? [] : (L.obstacles ?? []).filter((o) => o.full && o.kind === "wall" && dividesFloor(o.xb, (x, y) => floorAt(x, y, full)));
  let verdict = bounded;
  if (walls.length) {
    if (verdict === "PASS") verdict = "REVIEW";
    const ids = walls.slice(0, NOTE_IDS).map((o) => clipLine(o.id, 40));
    notes.push(
      `full-height wall(s) ${ids.join(", ")}${walls.length > NOTE_IDS ? ", …" : ""} inside the area have floor on both sides — the distance is measured in plan, through walls, and the check cannot tell which heads serve which room: check each enclosed room as its own area / 영역 안의 벽 양쪽에 바닥이 있습니다 — 수평거리는 벽을 지나 평면으로 재므로 어느 헤드가 어느 실을 담당하는지 알 수 없습니다. 벽으로 나뉜 실마다 따로 area 로 검토하십시오`,
    );
  }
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
      max_bound_m: bounded === "PASS" ? Math.min(Ushow, lim) : Ushow,
      heads_counted: all.length,
      area: area.kind === "xb" ? area.xb : area.pts,
      ...(walls.length ? { dividing_walls: walls.map((o) => o.id) } : {}),
    },
    ...(notes.length ? { note: notes.join(" · ") } : {}),
  };
}

/**
 * The wall divides the floor: floor lies beside both of its long faces (both pairs of faces for a square one). A wall
 * along the area edge has floor on one side only; a wall that is part of a solid block has an obstacle on one side.
 */
function dividesFloor(r: Rect, floor: (x: number, y: number) => boolean): boolean {
  const w = r[1] - r[0];
  const h = r[3] - r[2];
  const sides = (across: "x" | "y") => {
    let a = false;
    let b = false;
    for (let k = 0; k < WALL_SIDE_PROBES && !(a && b); k++) {
      const t = (k + 0.5) / WALL_SIDE_PROBES;
      if (across === "x") {
        const y = r[2] + t * h;
        a ||= floor(r[0] - FACE_PROBE_M, y);
        b ||= floor(r[1] + FACE_PROBE_M, y);
      } else {
        const x = r[0] + t * w;
        a ||= floor(x, r[2] - FACE_PROBE_M);
        b ||= floor(x, r[3] + FACE_PROBE_M);
      }
    }
    return a && b;
  };
  return w < h - EPS ? sides("x") : h < w - EPS ? sides("y") : sides("x") || sides("y");
}

function checkSkip(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const lim = paramNum(P, "min_spacing_m")!;
  const th = L.heads.filter((h) => h.type === "closed");
  const ex = L.existing.filter((h) => h.type === "closed");
  if (!th.length) return { verdict: "N/A", limit: lim, unit: "m", note: "no new closed heads / 새 폐쇄형 헤드가 없습니다" };
  // sweep over x: only pairs closer than the limit (and the nearest pair) are looked at; existing–existing pairs are not.
  // Heads at clearly different heights (rack tiers, above and below a duct) are not pairs of this rule (its statement
  // leaves them to other conditions); they are named in the note. Heads without z count as one level (conservative).
  const all = [...th.map((h) => ({ h, isNew: true })), ...ex.map((h) => ({ h, isNew: false }))].sort((a, b) => a.h.x - b.h.x);
  const pairs: { a: string; b: string; dist: number; existing?: string }[] = [];
  const otherLevel: string[] = [];
  let nOther = 0;
  let dmin = Infinity;
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++) {
      const dx = all[j].h.x - all[i].h.x;
      if (dx >= Math.max(lim, dmin) + EPS) break;
      if (!all[i].isNew && !all[j].isNew) continue;
      const d = Math.hypot(dx, all[j].h.y - all[i].h.y);
      const za = all[i].h.z;
      const zb = all[j].h.z;
      if (za !== undefined && zb !== undefined && Math.abs(za - zb) > SKIP_LEVEL_GAP_M + EPS) {
        if (d < lim - EPS && nOther++ < NOTE_IDS) otherLevel.push(`${clipLine(all[i].h.id, 40)}–${clipLine(all[j].h.id, 40)}`);
        continue;
      }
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
      ...(nOther ? { pairs_other_level: nOther, level_gap_m: SKIP_LEVEL_GAP_M } : {}),
    },
    ...(nOther
      ? {
          note: `${nOther} pair(s) closer than ${lim} m at heights more than ${SKIP_LEVEL_GAP_M} m apart are not judged by this rule (heads on different levels — check them with the shield / tier conditions): ${otherLevel.join(", ")}${nOther > NOTE_IDS ? ", …" : ""} / 높이가 다른 헤드 쌍은 이 규칙으로 판단하지 않습니다 — 차폐판·단별 조건으로 확인하십시오`,
        }
      : {}),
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

/** A rule param given as a list of names (or one name), lower-cased. */
const nameSet = (v: unknown) => new Set((Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((k) => String(k).trim().toLowerCase()).filter(Boolean));

function checkAttach(P: Record<string, unknown>, L: LayoutInput): Outcome {
  const lim = paramNum(P, "max_m")!;
  const underKinds = new Set([...nameSet(P.review_under_kinds)].map((k) => OBSTACLE_KIND.get(key(k)) ?? k));
  const reviewRoles = nameSet(P.review_roles);
  if (L.ceiling_m === undefined && !L.heads.some((h) => h.surface_z !== undefined))
    return { verdict: "REVIEW", limit: lim, unit: "m", note: "ceiling_m is missing (or give surface_z per head) / 천장 높이(ceiling_m)가 없습니다" };
  const under = (L.obstacles ?? []).filter((o) => !o.full && underKinds.has(o.kind));
  const viol: Record<string, unknown>[] = [];
  const review: Record<string, unknown>[] = [];
  const byRole = new Map<string, Set<number>>();
  let maxClosed: number | null = null;
  const surfaces = { surface_z: 0, ceiling: 0 };
  for (const h of L.heads) {
    if (h.z === undefined) {
      review.push({ head: h.id, issue: "z missing / 높이 없음" });
      continue;
    }
    // A head under a duct / shelf / beam of a listed kind is mounted under an obstruction: the rule's exception clauses
    // decide its distance, so neither the obstacle's underside nor the ceiling gives a PASS or a FAIL.
    const hit = under.find((o) => inFootprint(h, o) && (!o.z || h.z! <= o.z[1] + EPS));
    if (hit) {
      review.push({
        head: h.id,
        obstacle: hit.id,
        issue: hit.z
          ? `under ${hit.kind} ${hit.id} — judge the mounting distance with the obstruction / beam clauses of the rule / 장애물 아래 헤드 — 관련 조항으로 검토`
          : `under ${hit.kind} ${hit.id} without z — judge with the obstruction / beam clauses of the rule / 장애물 높이 없음 — 관련 조항으로 검토`,
      });
      continue;
    }
    // review_roles names the roles of heads without a thermal element (open dependent heads); they are reviewed like any
    // open head below. A closed head has a thermal element, so its distance is measured whatever its role.
    let d: number | undefined;
    let from = "";
    if (h.surface_z !== undefined) {
      d = h.surface_z - h.z;
      from = "surface_z";
    }
    if (d === undefined) {
      if (L.ceiling_m === undefined) {
        review.push({ head: h.id, issue: "no mounting surface — give ceiling_m or surface_z / 부착면 높이 없음" });
        continue;
      }
      d = L.ceiling_m - h.z;
      from = "ceiling";
    }
    surfaces[from === "surface_z" ? "surface_z" : "ceiling"]++;
    const k = h.role ?? h.type;
    if (!byRole.has(k)) byRole.set(k, new Set());
    byRole.get(k)!.add(r3(d));
    if (h.type === "closed") maxClosed = maxClosed === null ? d : Math.max(maxClosed, d);
    if (d < -EPS) viol.push({ head: h.id, dist_m: disp(d, lim), from, issue: "above its mounting surface / 부착면보다 높음" });
    else if (d > lim + EPS)
      (h.type === "open" ? review : viol).push({ head: h.id, type: h.type, ...(h.role && reviewRoles.has(h.role) ? { role: h.role } : {}), dist_m: disp(d, lim), from });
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
      ...(reviewRoles.size ? { review_roles: [...reviewRoles] } : {}),
    },
    ...(review.length && !viol.length
      ? { note: "open heads (dependent heads without a thermal element), heads under a duct / shelf / beam or without z — judge with the obstruction / mounting clauses of the rule; closed heads are measured whatever their role / 개방형·장애물 아래 헤드는 관련 조항과 함께 검토, 폐쇄형은 역할과 무관하게 측정" }
      : {}),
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
  const rtiMax = paramNum(P, "rti_max");
  for (const h of th) {
    if (!h.response && h.rti !== undefined) {
      // known only by its RTI: quick-response when the RTI is at most the rule's rti_max
      if (want !== "QR" || rtiMax === undefined)
        unknown.push({ head: h.id, rti: h.rti, issue: `RTI given but the rule ${want !== "QR" ? `asks for ${want}` : "gives no rti_max"} — confirm the response type / RTI 로 판정할 수 없습니다` });
      else if (h.rti > rtiMax + EPS) bad.push({ head: h.id, rti: h.rti, rti_max: rtiMax });
    } else if (!h.response) unknown.push({ head: h.id, issue: "response type not given / 반응 특성 미지정" });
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
  if (items.length) return { ...base, verdict: "FAIL", items, ...(unzonedNote ? { note: unzonedNote } : {}) };
  // the rule also asks for a pressure: the flow alone does not pass it
  if (p !== undefined && L.supply.pressure_MPa === undefined)
    return {
      ...base,
      verdict: "REVIEW",
      note: join(`supply.pressure_MPa is missing — the rule asks for ${p} MPa at the heads; compare it with the water supply / 급수 압력(pressure_MPa)이 없습니다 — 규칙의 방수압과 대조하십시오`, unzonedNote),
    };
  return { ...base, verdict: "PASS", items, ...(unzonedNote ? { note: unzonedNote } : {}) };
}

function ceilingObstacles(L: LayoutInput): Obstacle[] {
  return (L.obstacles ?? []).filter((o) => !o.full);
}

/** Heads (new and kept existing) strictly below the obstacle's underside inside its footprint. */
const headsBelow = (L: LayoutInput, o: Obstacle) => [...L.heads, ...L.existing].filter((h) => inFootprint(h, o) && h.z !== undefined && o.z !== undefined && h.z < o.z[0] - EPS);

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
    const unknown = [...L.heads, ...L.existing].filter((h) => inFootprint(h, o) && h.z === undefined);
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
  // an entry read from a file is named by its position unless it reads as a node id (file content is not echoed)
  const spaceName = (i: number) => {
    const src = L.spaceSources?.[i];
    const s = L.spaces[i];
    return src && !ID_RE.test(s) ? src : src ? `${src} ${clipLine(s, 60)}` : clipLine(s, 60);
  };
  for (let i = 0; i < L.spaces.length; i++) {
    let id: string;
    try {
      id = g.resolve(L.spaces[i], ["SpaceType", "InstallCondition"]);
    } catch (err) {
      if (L.spaceSources?.[i]) {
        notes.push(`${spaceName(i)}: not one space type or condition of the loaded packs — skipped / 공간 유형·조건을 찾지 못해 건너뜁니다`);
        continue;
      }
      if (L.files) {
        notes.push(`${clipLine(L.spaces[i], 60)}: ${oneLine((err as Error).message)} — skipped / 건너뜁니다`);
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
        ? `no design rule applies to ${L.spaces.map((_, i) => spaceName(i)).join(", ")} — check the ids with bulc_onto_rules_for / 적용되는 설계 규칙이 없습니다`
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
  // a layout checked without any coverage rule is not a covered layout, with or without an area (when every rule is a
  // MANUAL checklist item the overall verdict is already REVIEW and the closing line says nothing was machine-checked)
  if (!results.some((r) => r.check === "coverage") && results.some((r) => r.verdict !== "MANUAL"))
    results.push({
      rule: NO_COVERAGE_RULE,
      label: "수평거리 규칙 없음 / no coverage rule",
      check: "coverage",
      severity: "warning",
      verdict: "REVIEW",
      items: [],
      details: {},
      note:
        "수평거리 규칙이 선택되지 않아 헤드 간격·방호 범위는 검토되지 않았습니다 — 구조 조건(COND:Fire-Resistive / COND:Other-Structure)이나 한계를 정하는 공간 유형을 주세요 / no coverage rule selected, so the head spacing was not checked — give the construction condition or a space type that sets the limit" +
        (L.area ? "" : " · 검토 영역(area)도 없습니다 / no area was given either"),
      basis: [],
      via: [],
      packs: [],
      user_packs: [],
    });
  // a head far outside the area is usually a unit (mm) or origin mistake: name it
  if (L.area) {
    const [ax0, ax1, ay0, ay1] = areaBox(L.area);
    const far = [...L.heads, ...L.existing].filter((h) => rectDist(h.x, h.y, [ax0, ax1, ay0, ay1]) > FAR_HEAD_M);
    if (far.length)
      notes.push(
        `${far.length} head(s) lie more than ${FAR_HEAD_M} m outside the area: ${far
          .slice(0, NOTE_IDS)
          .map((h) => clipLine(h.id, 40))
          .join(", ")}${far.length > NOTE_IDS ? ", …" : ""} — usually a unit (mm) or origin mistake / 영역에서 ${FAR_HEAD_M} m 넘게 떨어진 헤드가 있습니다(단위·원점 확인)`,
      );
  }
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
