// bulc_onto_check_layout — a sprinkler head layout against the machine parameters of the applicable design rules.
import { formatLayoutReport, LAYOUT_ARGS, layoutFromArgs, layoutFromFiles } from "../ontology/layout.js";
import { OntologyError } from "../ontology/types.js";
import { obj, readOnly, type LocalTool } from "./types.js";
import { guard, listArg, objArg, ONTO_PREFIX, result, textArg } from "./onto-common.js";

const xy = { type: "number" };

/** The layout arguments the two files replace (space and rules are added to what the files give). */
const FILE_REPLACED = ["area", "heads", "obstacles", "ceiling_m", "system", "supply", "design_heads"];

/** A list argument: a list, or a JSON list sent as text. */
function listOrJson(args: Record<string, unknown>, key: string): unknown {
  const v = args[key];
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t) return undefined;
  if (t.startsWith("[")) {
    try {
      const parsed = JSON.parse(t) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // reported below
    }
  }
  throw new OntologyError(`argument ${key} must be a list [{…}, …]; the text sent is not a JSON list / ${key} 인자는 목록이어야 합니다`);
}

export const ontoCheckLayout: LocalTool = {
  def: {
    name: "bulc_onto_check_layout",
    title: "Check a head layout against the rules",
    description:
      `${ONTO_PREFIX} Checks a head layout against the params of the rules that apply (space → bulc_onto_rules_for, and/or rules): ` +
      "coverage (exact bound), skip_pairs, clearance, attach (surface_z, else ceiling_m; under " +
      "a listed duct / shelf / beam or of a listed role → REVIEW), qr_heads, system_type, zone_flow (flow, and pressure if the rule " +
      "gives one), duct_below, obstruction; others MANUAL. Distance runs through walls: an inner full-height wall with floor on both " +
      "sides makes a coverage PASS REVIEW — check each room as its own area. No coverage rule → REVIEW. Obstacle kinds: column, " +
      "wall, duct, shelf, beam, pipe, light (plurals, 기둥, 벽 understood; others refused). Units m, L/min, MPa. Or space_file + " +
      "layout_file (absolute JSON paths): the files give the layout; inline layout values are not used. Unused arguments are named " +
      "in the notes. A PASS is a rule check, not an approval. 배치 규칙 검토.",
    inputSchema: obj({
      space: { type: "array", items: { type: "string" }, description: "Space types / conditions, e.g. [SPACE:Underground-Carpark, COND:Column-Adjacent]" },
      rules: { type: "array", items: { type: "string" }, description: "Rule ids to check in addition" },
      area: {
        type: "object",
        description: "Area to cover: {xb: [x1,x2,y1,y2]} or {polygon: [[x,y], …]} in m (one of the two, positive size)",
        properties: { xb: { type: "array", items: xy, minItems: 4, maxItems: 4 }, polygon: { type: "array", items: { type: "array", items: xy, minItems: 2, maxItems: 2 } } },
      },
      heads: {
        type: "array",
        description: "Heads: {id, x, y, z?, surface_z?, type?: closed|open, response?: QR|SR|ESFR, k?, zone?, role?: main|closed|dep} (m); ids must differ",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            x: xy,
            y: xy,
            z: { type: "number", description: "Deflector height (m)" },
            surface_z: { type: "number", description: "Height of the surface the head is mounted on (m); default ceiling_m" },
            type: { type: "string", enum: ["closed", "open"] },
            response: { type: "string", description: "QR | SR | ESFR (quick, fast, 조기반응형, standard, 표준반응형 … understood)" },
            k: { type: "number", description: "K factor" },
            zone: { type: "string" },
            role: { type: "string", description: "main | closed | dep | open (used when type is not given)" },
          },
          required: ["x", "y"],
        },
      },
      obstacles: {
        type: "array",
        description:
          "Obstacles: {id?, kind: column|wall|duct|shelf|beam|pipe|light, xb: [x1,x2,y1,y2] (or an FDS XB with z1,z2), z?: [z1,z2], width_m?}; [] = none",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            kind: { type: "string", enum: ["column", "wall", "duct", "shelf", "beam", "pipe", "light"] },
            xb: { type: "array", items: xy, minItems: 4, maxItems: 6 },
            z: { type: "array", items: xy, minItems: 2, maxItems: 2 },
            width_m: xy,
          },
          required: ["kind", "xb"],
        },
      },
      ceiling_m: { type: "number", description: "Ceiling (mounting surface) height in m" },
      system: { type: "string", description: "System type: wet | dry | preaction | deluge | vacuum (습식, 건식, 준비작동식, 일제살수식, 부압식, wet pipe … understood)" },
      supply: { type: "object", properties: { flow_Lmin: xy, pressure_MPa: xy }, description: "Water supply: flow in L/min, pressure in MPa" },
      design_heads: { type: "integer", minimum: 1, description: "Heads assumed to operate together (design number)" },
      space_file: { type: "string", description: "Absolute path of a space-model JSON (ev_zone.xb / domain_xb, columns, walls, ceiling_m, …)" },
      layout_file: { type: "string", description: "Absolute path of a layout JSON {heads: [{id,x,y,z,role,zone}], mode?}; with space_file, the files give the layout" },
    }),
    annotations: { title: "Check a head layout against the rules", ...readOnly },
  },
  run: (args, ctx) =>
    guard(() => {
      const spaceFile = textArg(args, "space_file");
      const layoutFile = textArg(args, "layout_file");
      const space = listArg(args, "space");
      const rules = listArg(args, "rules");
      let input;
      if (spaceFile || layoutFile) {
        if (!spaceFile || !layoutFile) return result("space_file 과 layout_file 을 함께 주십시오 / give both space_file and layout_file.", { error: "space_file and layout_file go together" }, true);
        input = layoutFromFiles(spaceFile, layoutFile);
        input.spaces.push(...space);
        input.rules.push(...rules);
        // the files win: inline layout values next to them are reported, not merged
        const inline = FILE_REPLACED.filter((k) => args[k] !== undefined && args[k] !== null);
        if (inline.length)
          input.notes.push(
            `argument(s) ${inline.join(", ")} not used — space_file and layout_file give the layout (space and rules are added) / 파일을 줄 때는 ${inline.join(", ")} 인자를 쓰지 않습니다`,
          );
        const unknown = Object.keys(args).filter((k) => !LAYOUT_ARGS.includes(k));
        if (unknown.length)
          input.notes.push(
            `argument(s) not used: ${unknown
              .slice(0, 5)
              .map((k) => k.slice(0, 30))
              .join(", ")}${unknown.length > 5 ? ", …" : ""} — accepted: ${LAYOUT_ARGS.join(", ")} / 쓰지 않은 인자가 있습니다`,
          );
      } else {
        const heads = listOrJson(args, "heads");
        if (!Array.isArray(heads)) return result("heads 가 필요합니다(또는 space_file + layout_file) / heads are required (or space_file + layout_file).", { error: "heads are required" }, true);
        const obstacles = listOrJson(args, "obstacles");
        const area = typeof args.area === "string" && args.area.trim().startsWith("{") ? objArg(args, "area") : args.area;
        const supply = typeof args.supply === "string" ? objArg(args, "supply") : args.supply;
        input = layoutFromArgs({ ...args, heads, obstacles, area, supply, space, rules });
      }
      const rep = ctx.onto.checkLayout(input);
      return result(formatLayoutReport(rep), rep as unknown as Record<string, unknown>);
    }),
};
