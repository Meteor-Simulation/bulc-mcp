// Domain ontology packs — shared types.
//
// A pack is a folder of YAML modules (one of them `module: meta` with the vocabulary). Packs are layered: built-in packs
// first (folder-name order), then user packs (id order); a node id defined again by a later pack is an overlay.

export interface ClassDef {
  prefix: string;
  label?: string;
  label_en?: string;
  group?: string;
  [k: string]: unknown;
}

export interface RelationDef {
  label?: string;
  label_en?: string;
  inverse?: string;
  [k: string]: unknown;
}

export interface PackMeta {
  id?: string;
  title?: string;
  title_en?: string;
  version?: string;
  namespace?: string;
  prefix?: string;
  description?: string;
  requires?: string[];
  [k: string]: unknown;
}

export interface Source {
  title?: string;
  ref?: string;
  url?: string;
  retrieved?: string;
  status?: string;
  [k: string]: unknown;
}

export interface RelItem {
  type: string;
  target: string;
  note?: string;
}

/** A node as written in one pack (normalised; fields absent in the YAML stay undefined). */
export interface NodeDef {
  id: string;
  class?: string;
  label?: string;
  label_en?: string;
  aliases?: string[];
  summary?: string;
  props?: Record<string, unknown>;
  source?: Source;
  rel?: RelItem[];
}

export interface PackNode extends NodeDef {
  /** Module file name (e.g. 30_rules.yaml). */
  file: string;
  module: string;
  /** 1-based line of the node in its file (0 when unknown). */
  line: number;
}

export type Level = "error" | "warning";

export interface Issue {
  level: Level;
  code: string;
  message: string;
  pack?: string;
  file?: string;
  line?: number;
  id?: string;
}

export interface ModuleInfo {
  file: string;
  module: string;
  nodes: number;
}

/** One pack as read from disk, before layering. */
export interface RawPack {
  id: string;
  /** Pack folder (for user packs: <user dir>/<id>). */
  dir: string;
  /** Folder that holds the YAML files (the pack folder or its src/). */
  srcDir: string;
  builtin: boolean;
  meta: PackMeta;
  metaFile: string | null;
  classes: Record<string, ClassDef>;
  relations: Record<string, RelationDef>;
  sourceStatus: Record<string, string>;
  /** Extra non-machine check kinds the pack declares (meta `check_kinds`). */
  checkKinds: string[];
  modules: ModuleInfo[];
  nodes: PackNode[];
  /** Problems found while reading (YAML errors, bad shapes). */
  readIssues: Issue[];
}

/** A node of the layered graph. */
export interface GraphNode {
  id: string;
  class: string;
  label: string;
  label_en?: string;
  aliases: string[];
  summary?: string;
  props: Record<string, unknown>;
  source: Source;
  /** Packs that define this node, base first. */
  packs: string[];
  /** Module of the first definition. */
  module: string;
}

export interface Edge {
  s: string;
  p: string;
  o: string;
  note?: string;
  /** Pack that states the relation. */
  pack: string;
  /** The target is defined in no loaded pack. */
  dangling?: boolean;
}

export interface Vocabulary {
  classes: Record<string, ClassDef>;
  relations: Record<string, RelationDef>;
  sourceStatus: Record<string, string>;
  checkKinds: Set<string>;
  /** prefix → class name */
  prefixClass: Map<string, string>;
}

export interface PackSummary {
  id: string;
  title: string;
  title_en?: string;
  version?: string;
  builtin: boolean;
  path: string;
  nodes: number;
  edges: number;
  classes: Record<string, number>;
  source_status: Record<string, number>;
  errors: number;
  warnings: number;
}

export const ID_RE = /^[A-Z][A-Z0-9]*:[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Device names Windows reserves (also with an extension): a folder of that name cannot be created or opened. */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Why a pack id cannot be used, or null when it is fine. The pack id is also the folder name. */
export function packIdProblem(id: string): string | null {
  if (!PACK_ID_RE.test(id)) return "use lower-case letters, digits, '.', '_' or '-' (first a letter or digit, at most 64)";
  if (id.endsWith(".")) return "must not end with '.' (Windows drops it from folder names)";
  if (WINDOWS_RESERVED.test(id)) return "is a device name reserved by Windows (con, prn, aux, nul, com1…, lpt1…)";
  return null;
}
export const SEVERITIES = ["error", "warning", "info"] as const;
export const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 };

/** Check kinds bulc_onto_check_layout evaluates from the rule's params. */
export const MACHINE_CHECKS = [
  "coverage",
  "skip_pairs",
  "clearance",
  "attach",
  "qr_heads",
  "system_type",
  "zone_flow",
  "duct_below",
  "obstruction",
] as const;
/** Recognised kinds that are judged by a person or by a simulation result (verdict MANUAL). */
export const MANUAL_CHECKS = ["layout", "sim_verdict", "manual"] as const;

/** Parameters each machine check reads from DesignRule.props.params. */
export const CHECK_PARAMS: Record<string, string[]> = {
  coverage: ["limit_m"],
  skip_pairs: ["min_spacing_m"],
  clearance: ["clear_radius_m", "wall_clear_m"],
  attach: ["max_m"],
  qr_heads: ["head_type"],
  system_type: ["system"],
  zone_flow: ["q_head_Lmin"],
  duct_below: ["width_limit_m"],
  obstruction: ["spacing_factor"],
};

/** Relations that make up the space hierarchy for rules_for. */
export const HIERARCHY_RELS = new Set(["located_in", "part_of", "is_a"]);
export const SPACE_CLASSES = new Set(["SpaceType", "InstallCondition"]);

export class OntologyError extends Error {
  constructor(
    message: string,
    readonly issues: Issue[] = [],
  ) {
    super(message);
    this.name = "OntologyError";
  }
}
