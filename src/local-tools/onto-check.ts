// bulc_onto_check_layout — a sprinkler head layout against the machine parameters of the applicable design rules.
import { formatLayoutReport, layoutFromArgs, layoutFromFiles } from "../ontology/layout.js";
import { argString, obj, readOnly, type LocalTool } from "./types.js";
import { guard, ONTO_PREFIX, result, strList } from "./onto-common.js";

const xy = { type: "number" };

export const ontoCheckLayout: LocalTool = {
  def: {
    name: "bulc_onto_check_layout",
    title: "Check a head layout against the rules",
    description:
      `${ONTO_PREFIX} Checks a sprinkler head layout against the params of the design rules that apply (space → bulc_onto_rules_for, ` +
      "and/or rules): coverage (largest distance to the nearest head, bounded exactly), skip_pairs, clearance (columns, walls), attach " +
      "(mounting surface − z: surface_z, else ceiling_m), qr_heads, system_type, zone_flow (heads opening together × flow vs supply), " +
      "duct_below, obstruction; other rules come back MANUAL. Verdicts PASS / FAIL / REVIEW (input missing, a judgement, or within " +
      "numerical tolerance) / MANUAL / N/A, with measured, limit, items, basis and source pack. An area with no coverage rule selected is " +
      "REVIEW; the overall verdict is never PASS when no rule was machine-checked. Units m, L/min, MPa (an area side over 2 km → REVIEW: " +
      "check units). Or give space_file + layout_file (absolute JSON paths). A PASS is a rule check, not an approval — verify with BULC. " +
      "배치 규칙 검토.",
    inputSchema: obj({
      space: { type: "array", items: { type: "string" }, description: "Space types / conditions, e.g. [SPACE:Underground-Carpark, COND:Column-Adjacent]" },
      rules: { type: "array", items: { type: "string" }, description: "Rule ids to check in addition" },
      area: {
        type: "object",
        description: "Area to cover: {xb: [x1,x2,y1,y2]} or {polygon: [[x,y], …]} in m",
        properties: { xb: { type: "array", items: xy, minItems: 4, maxItems: 4 }, polygon: { type: "array", items: { type: "array", items: xy, minItems: 2, maxItems: 2 } } },
      },
      heads: {
        type: "array",
        description: "Heads: {id, x, y, z?, surface_z?, type?: closed|open, response?: QR|SR|ESFR, k?, zone?, role?: main|closed|dep} (m)",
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
        description: "Obstacles: {id?, kind: column|wall|duct|shelf|beam|pipe|light, xb: [x1,x2,y1,y2], z?: [z1,z2], width_m?}; [] = none",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            kind: { type: "string", enum: ["column", "wall", "duct", "shelf", "beam", "pipe", "light"] },
            xb: { type: "array", items: xy, minItems: 4, maxItems: 4 },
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
      layout_file: { type: "string", description: "Absolute path of a layout JSON {heads: [{id,x,y,z,role,zone}], mode?}" },
    }),
    annotations: { title: "Check a head layout against the rules", ...readOnly },
  },
  run: (args, ctx) =>
    guard(() => {
      const spaceFile = argString(args, "space_file");
      const layoutFile = argString(args, "layout_file");
      let input;
      if (spaceFile || layoutFile) {
        if (!spaceFile || !layoutFile) return result("space_file 과 layout_file 을 함께 주십시오 / give both space_file and layout_file.", { error: "space_file and layout_file go together" }, true);
        input = layoutFromFiles(spaceFile, layoutFile);
        input.spaces.push(...strList(args.space));
        input.rules.push(...strList(args.rules));
      } else {
        if (!Array.isArray(args.heads)) return result("heads 가 필요합니다(또는 space_file + layout_file) / heads are required (or space_file + layout_file).", { error: "heads are required" }, true);
        input = layoutFromArgs({ ...args, space: strList(args.space), rules: strList(args.rules) });
      }
      const rep = ctx.onto.checkLayout(input);
      return result(formatLayoutReport(rep), rep as unknown as Record<string, unknown>);
    }),
};
