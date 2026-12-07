// Writing bulc_onto_* tools (user packs only): create_pack, upsert_node, link, remove, record_case, build, import.
import type { NodeDef } from "../ontology/types.js";
import type { OverlayInfo } from "../ontology/graph.js";
import { OntologyError } from "../ontology/types.js";
import { obj, type LocalTool } from "./types.js";
import { boolArg, clip, fmtIssues, guard, listArg, objArg, oneLine, ONTO_PREFIX, result, textArg, writeHints } from "./onto-common.js";

const need = (what: string) => result(`${what} 가 필요합니다 / ${what} is required.`, { error: `${what} is required` }, true);

const str = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const strs = (description?: string) => ({ type: "array", items: { type: "string" }, ...(description ? { description } : {}) });
// Arguments that take several forms carry a list of types (not a bare anyOf): clients that only read "type" still see
// every accepted form, and the keywords of each form (items, properties) apply only to values of that form.
/** Ids or names: a list, or one comma-separated string. */
const idsOrText = (description: string) => ({ type: ["array", "string"], items: { type: "string" }, description });
const anyObject = (description: string) => ({ type: "object", additionalProperties: true, description });
/** An object, or the same object sent as JSON text. */
const objectOrText = (description: string) => ({ type: ["object", "string"], additionalProperties: true, description });

const nodeSchema = {
  type: "object",
  description: "Node: {id: PREFIX:Name, class, label (Korean), label_en?, aliases?, summary?, props?, source?: {title, ref, url, retrieved, status}, rel?: [[type, target], …]}",
  properties: {
    id: str("PREFIX:Name in ASCII, e.g. RULE:MY-RULE"),
    class: str("Class name, e.g. DesignRule (default: from the id prefix)"),
    label: str("Name (Korean)"),
    label_en: str("English name"),
    aliases: strs("Other names"),
    summary: str(),
    props: anyObject("DesignRule: {statement, params, severity: error|warning|info, check, bulc_tools?, bulc_rules?}; units in key names (_m, _Lmin, _MPa)"),
    source: {
      type: "object",
      description: "Where the knowledge comes from; status defaults to draft",
      properties: {
        title: str(),
        ref: str("Clause / page / document number"),
        url: str(),
        retrieved: str("Date, YYYY-MM-DD"),
        status: str("verified | verify-recommended | company-material | simulation | project-criterion | draft"),
        note: str(),
      },
      additionalProperties: true,
    },
    rel: { type: "array", items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3 }, description: "[[relation, target id], [relation, target id, note], …]" },
  },
  required: ["id"],
};

const classDefSchema = {
  type: "object",
  properties: { prefix: str("Id prefix in capitals, e.g. TEST"), label: str("Korean name"), label_en: str(), group: str() },
  required: ["prefix", "label"],
  additionalProperties: true,
};
const relationDefSchema = {
  type: "object",
  properties: { label: str("Korean name"), label_en: str(), inverse: str("Name of the inverse relation") },
  required: ["label"],
  additionalProperties: true,
};

/** "overlay of sprinkler — changes params (no source of its own: effective status draft)". */
function overlayText(o: OverlayInfo): string {
  const changes = [...o.rule_changes, ...(o.text_changes ?? [])].map(oneLine);
  return `overlay of ${o.base.map(oneLine).join(" + ")}${changes.length ? ` — changes ${changes.join(", ")}` : ""}${o.unsourced ? " — 자체 출처가 없어 유효 상태는 draft / no source of its own: effective status draft" : ""}`;
}

export const ontoCreatePack: LocalTool = {
  def: {
    name: "bulc_onto_create_pack",
    title: "Create an ontology pack",
    description:
      `${ONTO_PREFIX} Creates the user's own pack (e.g. their product, company rules, design cases) in the user ontology folder; it uses ` +
      "the built-in vocabulary unless classes / relations are added ({Name: {prefix, label, label_en, group}}, {name: {label, inverse}}). " +
      "Nodes of the pack may overlay built-in nodes (same id) and link to them; requires lists other user packs it builds on (they load first). " +
      "Then add nodes with bulc_onto_upsert_node. Works without the app. 사용자 온톨로지 팩을 만듭니다.",
    inputSchema: obj(
      {
        id: str("Pack id: lower-case letters, digits, '.', '_' or '-' (not ending in '.', not a Windows device name), e.g. my-company"),
        title: str("Title (Korean)"),
        title_en: str(),
        description: str(),
        namespace: str("RDF namespace IRI ending in # or / (default urn:bulc-mcp:ontology:<id>#)"),
        prefix: str("Turtle prefix for exports"),
        requires: strs("Packs this pack builds on (default: the built-in packs); a user pack listed here loads before this one"),
        classes: { type: "object", additionalProperties: classDefSchema, description: "Extra classes {Name: {prefix, label, label_en?, group?}}" },
        relations: { type: "object", additionalProperties: relationDefSchema, description: "Extra relations {name: {label, label_en?, inverse?}}" },
      },
      ["id", "title"],
    ),
    annotations: { title: "Create an ontology pack", ...writeHints, idempotentHint: false },
  },
  run: (args, ctx) =>
    guard(() => {
      const id = textArg(args, "id");
      const title = textArg(args, "title");
      if (!id) return need("id");
      if (!title) return need("title");
      const opt = (k: "title_en" | "description" | "namespace" | "prefix") => {
        const v = textArg(args, k);
        return v ? { [k]: v } : {};
      };
      const requires = listArg(args, "requires");
      const classes = objArg(args, "classes");
      const relations = objArg(args, "relations");
      const r = ctx.onto.createPack({
        id,
        title,
        ...opt("title_en"),
        ...opt("description"),
        ...opt("namespace"),
        ...opt("prefix"),
        ...(requires.length ? { requires } : {}),
        ...(classes ? { classes } : {}),
        ...(relations ? { relations } : {}),
      });
      return result(
        `팩 '${r.id}' 을 만들었습니다 / created pack '${r.id}'\n  folder ${r.path}\n  다음: bulc_onto_upsert_node 로 노드를 추가하고 bulc_onto_build 로 검증·내보내기 / next: add nodes, then build.`,
        r,
      );
    }),
};

export const ontoUpsertNode: LocalTool = {
  def: {
    name: "bulc_onto_upsert_node",
    title: "Add or update an ontology node",
    description:
      `${ONTO_PREFIX} Adds a node to a user pack or updates the pack's definition of it: given fields replace the stored ones (label, ` +
      "summary, statement …), props and source merge, aliases and relations are added. An id that exists in another pack becomes an overlay; " +
      "an overlay that changes a rule's statement / params / severity / check without its own source counts as draft. The YAML is edited in " +
      "place, so comments survive. New nodes go to the named module file or 90_added.yaml; source.status defaults to draft. Refused with the " +
      "reasons when the node is invalid; returns warnings, the overlay (base packs, changed rule fields) and the node as stored. Write only what " +
      "the user stated or a tool returned. Built-in packs are read-only. 노드를 추가·수정합니다.",
    inputSchema: obj(
      {
        pack: str("User pack id"),
        node: nodeSchema,
        module: str("Module (file) for a new node, e.g. rules or 30_rules.yaml (default 90_added.yaml; not the meta file)"),
      },
      ["pack", "node"],
    ),
    // an update replaces the stored label / summary / statement of the node: destructive for that pack's definition
    annotations: { title: "Add or update an ontology node", ...writeHints, destructiveHint: true },
  },
  run: (args, ctx) =>
    guard(() => {
      const pack = textArg(args, "pack");
      if (!pack) return need("pack");
      const node = objArg(args, "node");
      if (!node) return need("node");
      const r = ctx.onto.upsertNode(pack, node as unknown as NodeDef, textArg(args, "module"));
      const L = [
        `${r.created ? "추가 / added" : "수정 / updated"} ${r.node.id} (${r.node.class}) in ${pack} — ${r.path}`,
        `  ${clip(r.node.label, 80)}${r.node.label_en ? ` / ${clip(r.node.label_en, 80)}` : ""} [${oneLine(r.node.status ?? "-")}]`,
      ];
      if (r.overlay) L.push(`  ${overlayText(r.overlay)}`);
      if (r.warnings.length) L.push("경고 / warnings:", ...fmtIssues(r.warnings));
      return result(L.join("\n"), { pack, file: r.path, created: r.created, ...(r.overlay ? { overlay: r.overlay } : {}), warnings: r.warnings, node: r.node });
    }),
};

export const ontoLink: LocalTool = {
  def: {
    name: "bulc_onto_link",
    title: "Link two ontology nodes",
    description:
      `${ONTO_PREFIX} Adds one relation (from —type→ to, optional note) in a user pack. When from lives in another pack (e.g. a built-in ` +
      "clause or rule), an overlay stub is created in this pack to hold the relation. Relation types come from the vocabulary (based_on, " +
      "applies_to, constrains, mitigates, evidenced_by, located_in, …); a target that is not defined yet is a warning. 관계를 추가합니다.",
    inputSchema: obj(
      {
        pack: str("User pack id"),
        from: str("Subject node id"),
        type: str("Relation, e.g. based_on"),
        to: str("Target node id"),
        note: str(),
      },
      ["pack", "from", "type", "to"],
    ),
    annotations: { title: "Link two ontology nodes", ...writeHints },
  },
  run: (args, ctx) =>
    guard(() => {
      const pack = textArg(args, "pack");
      const from = textArg(args, "from");
      const type = textArg(args, "type");
      const to = textArg(args, "to");
      if (!pack || !from || !type || !to) return need("pack, from, type, to");
      const r = ctx.onto.link(pack, from, type, to, textArg(args, "note"));
      const L = [
        r.added
          ? `관계 추가 / added ${r.from} —${r.type}→ ${r.to} in ${pack}${r.overlay_stub ? ` (overlay stub of ${r.from})` : ""} — ${r.file}`
          : `이미 있는 관계입니다 / already there: ${r.from} —${r.type}→ ${r.to}`,
      ];
      if (r.warnings.length) L.push("경고 / warnings:", ...fmtIssues(r.warnings));
      return result(L.join("\n"), r as unknown as Record<string, unknown>);
    }),
};

export const ontoRemove: LocalTool = {
  def: {
    name: "bulc_onto_remove",
    title: "Remove an ontology node or relation",
    description:
      `${ONTO_PREFIX} Removes a node ({pack, id}) or one relation ({pack, from, type, to}) from a user pack's YAML. Removing a node reports ` +
      "the relations that now point to nothing; removing an overlay leaves the base node in place. Ask the user before removing. Built-in packs " +
      "are read-only. 노드나 관계를 삭제합니다.",
    inputSchema: obj(
      {
        pack: str("User pack id"),
        id: str("Node to remove"),
        from: str("Relation subject (with type and to)"),
        type: str("Relation type"),
        to: str("Relation target"),
      },
      ["pack"],
    ),
    annotations: { title: "Remove an ontology node or relation", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  run: (args, ctx) =>
    guard(() => {
      const pack = textArg(args, "pack");
      if (!pack) return need("pack");
      const id = textArg(args, "id");
      const from = textArg(args, "from");
      const type = textArg(args, "type");
      const to = textArg(args, "to");
      if (id && (from || type || to)) return result("id 또는 from/type/to 중 하나만 주십시오 / give either id or from + type + to.", { error: "id and from/type/to are exclusive" }, true);
      if (id) {
        const r = ctx.onto.removeNode(pack, id);
        const L = [`삭제 / removed ${r.id} from ${pack} — ${r.file}`];
        if (r.still_defined_by.length) L.push(`  ${r.id} 는 다른 팩에 남아 있습니다 / still defined by ${r.still_defined_by.join(", ")}`);
        if (r.dangling.length) L.push(`  이제 대상이 없는 관계 / relations now pointing to nothing: ${r.dangling.map((e) => `${e.s} —${e.p}→ (${e.pack})`).join(", ")}`);
        return result(L.join("\n"), r as unknown as Record<string, unknown>);
      }
      if (!from || !type || !to) return result("id, 또는 from + type + to 가 필요합니다 / give id, or from + type + to.", { error: "id or from/type/to is required" }, true);
      const r = ctx.onto.removeRelation(pack, from, type, to);
      return result(`관계 삭제 / removed ${r.from} —${r.type}→ ${r.to} from ${pack} — ${r.file}`, r as unknown as Record<string, unknown>);
    }),
};

const checkItemSchema = {
  type: "object",
  properties: {
    rule: str("DesignRule id"),
    check: str("Check kind"),
    verdict: str("PASS | FAIL | REVIEW | MANUAL | N/A"),
    measured: { type: ["number", "string"] },
    limit: { type: ["number", "string"] },
    unit: str(),
  },
  required: ["rule", "verdict"],
  additionalProperties: true,
};

export const ontoRecordCase: LocalTool = {
  def: {
    name: "bulc_onto_record_case",
    title: "Record a design case and its evidence",
    description:
      `${ONTO_PREFIX} Stores a design case (DesignCase, status draft or project-criterion) in a user pack with its relations: located_in ` +
      "the spaces / conditions, derived_from the rules (also those in checks), supersedes an earlier case, judged_by a criterion (CRIT id, or " +
      "text that becomes a Criterion node). simulation stores the BULC evidence as a Simulation node (status simulation, produced_by PROD:BULC, " +
      "evidenced_by from the case); assumptions are required when results are given. checks may be the structuredContent of " +
      "bulc_onto_check_layout. Without ids new ids are made; an id that already exists is refused unless overwrite is true, which replaces " +
      "the stored case (old relations and checks are kept only when given again). Record only " +
      "results a tool returned. 설계안과 BULC 근거를 기록합니다.",
    inputSchema: obj(
      {
        pack: str("User pack id"),
        case: {
          type: "object",
          description: "{id?, label, label_en?, summary?, space?, conditions?, rules?, layout?, supersedes?, status?: draft|project-criterion}",
          properties: {
            id: str("CASE:… (default: made from the label)"),
            label: str(),
            label_en: str(),
            summary: str(),
            space: idsOrText("Space type ids or names (SPACE:…)"),
            conditions: idsOrText("Installation condition ids or names (COND:…)"),
            rules: idsOrText("Design rule ids (RULE:…)"),
            layout: { type: ["string", "object"], additionalProperties: true, description: "Layout reference: a file path or the layout object" },
            supersedes: str("Earlier case id"),
            status: { type: "string", enum: ["draft", "project-criterion"] },
          },
          required: ["label"],
        },
        simulation: {
          type: "object",
          description: "{id?, label, summary?, tool?, inputs?, results?, assumptions?, project_file?}",
          properties: {
            id: str("SIM:… (default: made from the case id)"),
            label: str(),
            label_en: str(),
            summary: str(),
            tool: str("BULC tool that produced the results, e.g. spr_run_calc"),
            inputs: objectOrText("Inputs of the run"),
            results: objectOrText("Results as the tool returned them"),
            assumptions: {
              type: ["array", "string", "object"],
              items: { type: "string" },
              additionalProperties: true,
              description: "Required with results: a list, one text, or assumptions by name",
            },
            project_file: str("Absolute path of the BULC project"),
          },
          required: ["label"],
        },
        checks: {
          type: ["object", "array"],
          items: checkItemSchema,
          additionalProperties: true,
          description: "structuredContent of bulc_onto_check_layout ({results: [...]}) or a list of {rule, verdict, measured, limit}",
        },
        criterion: {
          type: ["string", "object"],
          properties: { id: str(), label: str(), summary: str(), statement: str(), props: anyObject("Machine params") },
          required: ["label"],
          additionalProperties: true,
          description: "CRIT id, criterion text (becomes a Criterion node), or {id?, label, summary?, statement?}",
        },
        overwrite: {
          type: "boolean",
          description: "Replace a case / simulation / criterion whose id already exists: the stored node is replaced by what is given now (default false: refused)",
        },
      },
      ["pack", "case"],
    ),
    // overwrite replaces a stored case (its old relations and checks are not kept): destructive
    annotations: { title: "Record a design case and its evidence", ...writeHints, destructiveHint: true, idempotentHint: false },
  },
  run: (args, ctx) =>
    guard(() => {
      const pack = textArg(args, "pack");
      if (!pack) return need("pack");
      const c = objArg(args, "case");
      if (!c) return need("case");
      const simulation = objArg(args, "simulation");
      let checks = args.checks;
      if (typeof checks === "string") {
        try {
          checks = JSON.parse(checks);
        } catch {
          throw new OntologyError("argument checks must be the structuredContent of bulc_onto_check_layout or a list of {rule, verdict}; the text sent is not valid JSON / checks 형식 오류");
        }
      }
      if (checks !== undefined && checks !== null && typeof checks !== "object")
        throw new OntologyError("argument checks must be the structuredContent of bulc_onto_check_layout or a list of {rule, verdict} / checks 형식 오류");
      const r = ctx.onto.recordCase(pack, {
        case: c as never,
        ...(simulation ? { simulation: simulation as never } : {}),
        ...(checks !== undefined && checks !== null ? { checks } : {}),
        ...(args.criterion !== undefined ? { criterion: args.criterion } : {}),
        overwrite: boolArg(args, "overwrite") === true,
      });
      const L = [`설계안 기록 / recorded ${r.case}${r.simulation ? ` with evidence ${r.simulation}` : ""} in ${pack}`];
      for (const n of r.nodes)
        L.push(`  ${n.id} (${n.class}) [${oneLine(n.status ?? "-")}] — ${clip(n.label, 80)}; relations ${n.out.map((g) => `${g.p}: ${g.items.map((i) => i.id).join(", ")}`).join("; ") || "-"}`);
      const warnings = r.written.flatMap((w) => w.warnings);
      if (warnings.length) L.push("경고 / warnings:", ...fmtIssues(warnings));
      return result(L.join("\n"), r as unknown as Record<string, unknown>);
    }),
};

export const ontoBuild: LocalTool = {
  def: {
    name: "bulc_onto_build",
    title: "Validate and export a pack",
    description:
      `${ONTO_PREFIX} Validates a pack (errors block, warnings do not) and, when it has no errors and export is not false, writes ` +
      "dist/: <id>.json, <id>.ttl (RDF/Turtle), graph.json, stats.json and graph.html — a self-contained graph viewer the user can open in a " +
      "browser (search, click a node for its summary, source status and relations). <id>.json can be imported again with bulc_onto_import. " +
      "Exports of a built-in pack go to the user folder's _dist. 팩을 검증하고 내보냅니다(그래프 뷰어 포함).",
    inputSchema: obj(
      {
        pack: str("Pack id"),
        export: { type: "boolean", description: "Write dist/ (default true)" },
      },
      ["pack"],
    ),
    annotations: { title: "Validate and export a pack", ...writeHints },
  },
  run: (args, ctx) =>
    guard(() => {
      const pack = textArg(args, "pack");
      if (!pack) return need("pack");
      const r = ctx.onto.build(pack, { export: boolArg(args, "export") });
      // counts is there when the pack has more findings than are listed: the totals come from it
      const L = [`${clip(pack, 64)}: ${r.ok ? "검증 통과 / valid" : "오류 / errors"} — errors ${r.counts?.errors ?? r.errors.length} · warnings ${r.counts?.warnings ?? r.warnings.length}`];
      if (r.errors.length) L.push(...fmtIssues(r.errors, 30), "오류를 고친 뒤 다시 빌드하십시오 / fix the errors and build again.");
      if (r.warnings.length) L.push(`  warnings by kind: ${Object.entries(r.warning_counts).map(([k, n]) => `${oneLine(k)} ${n}`).join(" · ")}`);
      if (r.counts?.unlisted) L.push(`  … ${r.counts.unlisted} more findings counted but not listed (all findings by kind: ${Object.entries(r.counts.codes).map(([k, n]) => `${oneLine(k)} ${n}`).join(" · ")})`);
      if (r.paths) L.push(`내보내기 / exported to ${r.paths.dir}`, `  graph viewer: ${r.paths.html}`, `  ${r.paths.json}`, `  ${r.paths.ttl}`);
      else if (r.ok) L.push("내보내지 않음 / not exported (export: false)");
      return result(L.join("\n"), { ...r, errors: r.errors, warnings: r.warnings.slice(0, 200) }, !r.ok);
    }),
};

export const ontoImport: LocalTool = {
  def: {
    name: "bulc_onto_import",
    title: "Import an ontology pack",
    description:
      `${ONTO_PREFIX} Imports a pack folder (or its src/), a single YAML module or an exported <id>.json into the user ontology folder. ` +
      "It is validated against the loaded packs first and nothing is written when it has errors or is not an ontology pack. An existing pack " +
      "is replaced only with overwrite: true: the old folder is moved to <user folder>/_backup/<id>-<date-time> (a replaced module file is " +
      "copied there), and the result names the backup, the files only the old pack had and the base nodes the pack overlays. The BULC MCP " +
      "installer imports side-loaded packs this way, with --overwrite. A pack folder that is a link (junction) is not replaced. Use absolute " +
      "paths. 팩 폴더·YAML·JSON 을 가져옵니다(덮어쓰면 이전 팩은 _backup 에 보관).",
    inputSchema: obj(
      {
        path: str("Absolute path of a pack folder, a .yaml module or an exported .json"),
        id: str("Pack id to use (default: meta.id or the folder / file name)"),
        overwrite: { type: "boolean", description: "Replace an existing pack (or module file) of that id; the old one goes to _backup" },
      },
      ["path"],
    ),
    annotations: { title: "Import an ontology pack", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  run: (args, ctx) =>
    guard(() => {
      const p = textArg(args, "path");
      if (!p) return need("path");
      const r = ctx.onto.importPack(p, { id: textArg(args, "id"), overwrite: boolArg(args, "overwrite") });
      const L = [`가져오기 완료 / imported '${r.id}' (${r.nodes} nodes, ${r.files.length} files)${r.replaced ? " — replaced the previous pack" : ""}`, `  folder ${r.path}`];
      if (r.backup) L.push(`  이전 내용 보관 / previous version kept in ${r.backup}`);
      if (r.only_in_previous.length)
        L.push(`  이전 팩에만 있던 파일 / files only the previous pack had (now in the backup): ${r.only_in_previous.slice(0, 20).map(oneLine).join(", ")}${r.only_in_previous.length > 20 ? ` … +${r.only_in_previous.length - 20}` : ""}`);
      if (r.overlaid.length) {
        const changed = r.overlaid.filter((o) => o.rule_changes.length || o.text_changes?.length);
        L.push(`  덮어쓴 기존 노드 / overlays ${r.overlaid.length} node(s) of other packs${changed.length ? `; rule fields or text changed in ${changed.length}` : ""}:`);
        for (const o of (changed.length ? changed : r.overlaid).slice(0, 15)) L.push(`    ${o.id} — ${overlayText(o)}`);
        if ((changed.length ? changed : r.overlaid).length > 15) L.push(`    … +${(changed.length ? changed : r.overlaid).length - 15} (structuredContent.overlaid)`);
      }
      if (Object.keys(r.warning_counts).length) L.push(`  warnings by kind: ${Object.entries(r.warning_counts).map(([k, n]) => `${k} ${n}`).join(" · ")}`);
      return result(L.join("\n"), r as unknown as Record<string, unknown>);
    }),
};

export const ONTO_WRITE_TOOLS = [ontoCreatePack, ontoUpsertNode, ontoLink, ontoRemove, ontoRecordCase, ontoBuild, ontoImport];
