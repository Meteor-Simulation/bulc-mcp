// Exports of one pack: <id>.json, <id>.ttl (RDF/Turtle), graph.json, stats.json and a self-contained graph.html viewer.
import fs from "node:fs";
import path from "node:path";
import type { Graph } from "./graph.js";
import type { Edge } from "./types.js";
import { viewerHtml } from "./viewer.js";

export interface ExportedNode {
  id: string;
  class: string;
  label: string;
  label_en?: string;
  aliases?: string[];
  summary?: string;
  props?: Record<string, unknown>;
  source?: Record<string, unknown>;
  module: string;
  packs: string[];
  /** The node is first defined by another pack; this pack overlays it. */
  overlay?: boolean;
  /** The definition exactly as this pack writes it (an overlay stub stays a stub) — what an import rebuilds. */
  own: Record<string, unknown>;
}

export interface PackExport {
  meta: Record<string, unknown>;
  /** Merged vocabulary the pack sees (built-in + earlier packs + its own). */
  classes: Record<string, unknown>;
  relations: Record<string, unknown>;
  source_status: Record<string, string>;
  /** Vocabulary and check kinds this pack declares itself (what an import writes into 00_meta.yaml). */
  own_vocabulary: { classes: Record<string, unknown>; relations: Record<string, unknown>; source_status: Record<string, string>; check_kinds: string[] };
  /** Merged view of each node (for consumers) plus `own`, the pack's own definition. */
  nodes: ExportedNode[];
  edges: { s: string; p: string; o: string; note?: string }[];
}

function packOrThrow(g: Graph, packId: string) {
  const st = g.pack(packId);
  if (!st) throw new Error(`pack ${packId} is not loaded`);
  return st;
}

export function packExport(g: Graph, packId: string): PackExport {
  const st = packOrThrow(g, packId);
  const defs = new Map(st.raw.nodes.map((x) => [x.id, x]));
  const nodes: ExportedNode[] = st.nodeIds.map((id) => {
    const n = g.nodes.get(id)!;
    const def = defs.get(id);
    const own: Record<string, unknown> = {};
    if (def) for (const k of ["id", "class", "label", "label_en", "aliases", "summary", "props", "source", "rel"] as const) if (def[k] !== undefined) own[k] = def[k];
    return {
      id: n.id,
      class: n.class,
      label: n.label,
      ...(n.label_en ? { label_en: n.label_en } : {}),
      ...(n.aliases.length ? { aliases: n.aliases } : {}),
      ...(n.summary ? { summary: n.summary } : {}),
      ...(Object.keys(n.props).length ? { props: n.props } : {}),
      ...(Object.keys(n.source).length ? { source: n.source } : {}),
      module: def?.module ?? n.module,
      packs: n.packs,
      ...(st.ownIds.has(id) ? {} : { overlay: true }),
      own,
    };
  });
  return {
    meta: { ...st.raw.meta, id: packId, builtin: st.raw.builtin, exported: new Date().toISOString() },
    classes: st.vocab.classes,
    relations: st.vocab.relations,
    source_status: st.vocab.sourceStatus,
    own_vocabulary: { classes: st.raw.classes, relations: st.raw.relations, source_status: st.raw.sourceStatus, check_kinds: st.raw.checkKinds },
    nodes,
    edges: st.edges.map((e) => ({ s: e.s, p: e.p, o: e.o, ...(e.note ? { note: e.note } : {}) })),
  };
}

// ── Turtle ────────────────────────────────────────────────────────────
const RESERVED_PREFIXES = new Set(["rdf", "rdfs", "owl", "xsd", "dcterms", "skos", "bulc"]);

/**
 * Turtle local name of a node id, one-to-one: the prefix part has no '_', so the first '_' marks the ':'; '.' is
 * percent-encoded (it may not end a local name, and RULE:A.B and RULE:A_B must stay different); other characters
 * outside [A-Za-z0-9_-] are percent-encoded too.
 */
function ttlLocal(id: string): string {
  const i = id.indexOf(":");
  return pctLocal(i >= 0 ? `${id.slice(0, i)}_${id.slice(i + 1)}` : id);
}

/** Percent-encode (UTF-8) every character outside [A-Za-z0-9_-]: a one-to-one Turtle local name. */
function pctLocal(s: string): string {
  let out = "";
  for (const ch of s) {
    if (/[A-Za-z0-9_-]/.test(ch)) out += ch;
    else for (const b of Buffer.from(ch, "utf8")) out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

const BACKSLASH = String.fromCharCode(92);

/** A Turtle string literal: quotes and backslashes escaped, every control character as a UCHAR escape. */
function ttlString(v: string): string {
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += `${BACKSLASH}"`;
    else if (ch === BACKSLASH) out += BACKSLASH + BACKSLASH;
    else if (c === 10) out += `${BACKSLASH}n`;
    else if (c === 13) out += `${BACKSLASH}r`;
    else if (c === 9) out += `${BACKSLASH}t`;
    else if (c < 32 || (c >= 127 && c <= 159) || c === 0x2028 || c === 0x2029) out += `${BACKSLASH}u${c.toString(16).toUpperCase().padStart(4, "0")}`;
    else out += ch;
  }
  return `"${out}"`;
}

function ttlLiteral(v: unknown, lang?: string): string {
  if (typeof v === "boolean") return `"${v}"^^xsd:boolean`;
  if (typeof v === "number" && Number.isFinite(v)) {
    const s = String(v);
    // an integer that JavaScript prints with an exponent (1e+21) is not an xsd:integer literal: write it as a double
    if (/e/i.test(s)) return `"${s}"^^xsd:double`;
    return Number.isInteger(v) ? `"${s}"^^xsd:integer` : `"${s}"^^xsd:decimal`;
  }
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return lang ? `${ttlString(s)}@${lang}` : ttlString(s);
}

export function toTurtle(g: Graph, packId: string): string {
  const st = packOrThrow(g, packId);
  // one prefix per pack: nodes and vocabulary terms live in the namespace of the pack that defines them first
  const prefixOf = new Map<string, string>();
  const nsOf = new Map<string, string>();
  const used = new Set<string>(RESERVED_PREFIXES);
  for (const p of g.packs) {
    const ns = typeof p.raw.meta.namespace === "string" && /^[a-z][a-z0-9+.-]*:[^\s<>"{}|^`\\]*$/i.test(p.raw.meta.namespace) ? p.raw.meta.namespace : `urn:bulc-mcp:ontology:${p.raw.id}#`;
    let pre = typeof p.raw.meta.prefix === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(p.raw.meta.prefix) ? p.raw.meta.prefix : `p${p.raw.id.replace(/[^A-Za-z0-9]/g, "")}`;
    if (!/^[A-Za-z]/.test(pre)) pre = `p${pre}`;
    let k = 2;
    const base = pre;
    while (used.has(pre)) pre = `${base}${k++}`;
    used.add(pre);
    prefixOf.set(p.raw.id, pre);
    nsOf.set(p.raw.id, ns);
  }
  const ownerOf = (kind: "classes" | "relations", name: string): string => {
    for (const p of g.packs) if (Object.hasOwn(p.raw[kind], name)) return p.raw.id;
    return packId;
  };
  const nodeName = (id: string): string => {
    const owner = g.nodes.get(id)?.packs[0] ?? packId;
    return `${prefixOf.get(owner)}:${ttlLocal(id)}`;
  };
  const term = (kind: "classes" | "relations", name: string) => `${prefixOf.get(ownerOf(kind, name))}:${name}`;
  const own = prefixOf.get(packId)!;
  const out: string[] = [];
  for (const p of g.packs) out.push(`@prefix ${prefixOf.get(p.raw.id)}: <${nsOf.get(p.raw.id)}> .`);
  out.push(
    "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .",
    "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
    "@prefix owl: <http://www.w3.org/2002/07/owl#> .",
    "@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .",
    "@prefix dcterms: <http://purl.org/dc/terms/> .",
    "@prefix skos: <http://www.w3.org/2004/02/skos/core#> .",
    "",
  );
  const meta = st.raw.meta;
  const ontIri = (nsOf.get(packId) ?? "").replace(/[#/]$/, "");
  out.push(`<${ontIri}> a owl:Ontology ; rdfs:label ${ttlLiteral(String(meta.title ?? packId), "ko")} ; owl:versionInfo ${ttlLiteral(String(meta.version ?? ""))} .`, "");
  const usedClasses = new Set(st.nodeIds.map((id) => g.nodes.get(id)!.class));
  for (const [name, c] of Object.entries(st.vocab.classes)) {
    if (!Object.hasOwn(st.raw.classes, name) && !usedClasses.has(name)) continue;
    const parts = [`${term("classes", name)} a owl:Class`, `rdfs:label ${ttlLiteral(String(c.label ?? name), "ko")}`];
    if (c.label_en) parts.push(`rdfs:label ${ttlLiteral(String(c.label_en), "en")}`);
    out.push(`${parts.join(" ; ")} .`);
  }
  out.push("");
  const usedRels = new Set(st.edges.map((e) => e.p));
  for (const [name, r] of Object.entries(st.vocab.relations)) {
    if (!Object.hasOwn(st.raw.relations, name) && !usedRels.has(name)) continue;
    const parts = [`${term("relations", name)} a owl:ObjectProperty`, `rdfs:label ${ttlLiteral(String(r.label ?? name), "ko")}`];
    if (r.label_en) parts.push(`rdfs:label ${ttlLiteral(String(r.label_en), "en")}`);
    if (r.inverse && /^[a-z][a-z0-9_]*$/.test(r.inverse)) parts.push(`owl:inverseOf ${prefixOf.get(ownerOf("relations", name))}:${r.inverse}`);
    out.push(`${parts.join(" ; ")} .`);
  }
  out.push(`${own}:sourceStatus a owl:DatatypeProperty .`, "");
  const bySubject = new Map<string, Edge[]>();
  for (const e of st.edges) {
    if (!bySubject.has(e.s)) bySubject.set(e.s, []);
    bySubject.get(e.s)!.push(e);
  }
  for (const id of st.nodeIds) {
    const n = g.nodes.get(id)!;
    const parts = [`${nodeName(id)} a ${term("classes", n.class)}`, `    dcterms:identifier ${ttlLiteral(id)}`, `    rdfs:label ${ttlLiteral(n.label, "ko")}`];
    if (n.label_en) parts.push(`    rdfs:label ${ttlLiteral(n.label_en, "en")}`);
    for (const a of n.aliases) parts.push(`    skos:altLabel ${ttlLiteral(a)}`);
    if (n.summary) parts.push(`    rdfs:comment ${ttlLiteral(n.summary, "ko")}`);
    if (n.source.status) parts.push(`    ${own}:sourceStatus ${ttlLiteral(n.source.status)}`);
    const src = ["title", "ref"].map((k) => n.source[k]).filter((v) => v !== undefined && v !== null && v !== "").join(" — ");
    if (src) parts.push(`    dcterms:source ${ttlLiteral(src)}`);
    for (const [k, v] of Object.entries(n.props)) {
      if (v === null || v === undefined) continue;
      // "p-" never starts a relation (snake_case) or class (UpperCamelCase) name, so a prop cannot share a relation's IRI
      parts.push(`    ${own}:p-${pctLocal(k)} ${ttlLiteral(v)}`);
    }
    for (const e of bySubject.get(id) ?? []) parts.push(`    ${term("relations", e.p)} ${nodeName(e.o)}`);
    out.push(`${parts.join(" ;\n")} .`, "");
  }
  return out.join("\n");
}

// ── graph.json / stats.json ───────────────────────────────────────────
export interface ViewerNode {
  id: string;
  class: string;
  label: string;
  label_en?: string;
  group: string;
  degree: number;
  status?: string;
  summary?: string;
  source?: string;
  url?: string;
  packs: string[];
  external?: boolean;
}

export function graphJson(g: Graph, packId: string) {
  const st = packOrThrow(g, packId);
  const ids = new Set(st.nodeIds);
  const mine = new Set(st.nodeIds);
  const edges = st.edges.filter((e) => !e.dangling);
  for (const e of edges) {
    ids.add(e.s);
    ids.add(e.o);
  }
  const deg = new Map<string, number>();
  for (const e of edges) {
    deg.set(e.s, (deg.get(e.s) ?? 0) + 1);
    deg.set(e.o, (deg.get(e.o) ?? 0) + 1);
  }
  const nodes: ViewerNode[] = [...ids].map((id) => {
    const n = g.nodes.get(id)!;
    const src = ["title", "ref"].map((k) => n.source[k]).filter((v) => v !== undefined && v !== null && v !== "").join(" — ");
    return {
      id,
      class: n.class,
      label: n.label,
      ...(n.label_en ? { label_en: n.label_en } : {}),
      group: g.vocab.classes[n.class]?.group ?? "other",
      degree: deg.get(id) ?? 0,
      ...(n.source.status ? { status: n.source.status } : {}),
      ...(n.summary ? { summary: n.summary } : {}),
      ...(src ? { source: src } : {}),
      ...(typeof n.source.url === "string" ? { url: n.source.url } : {}),
      packs: n.packs,
      ...(mine.has(id) ? {} : { external: true }),
    };
  });
  return {
    meta: { pack: packId, title: st.raw.meta.title ?? packId, title_en: st.raw.meta.title_en, version: st.raw.meta.version, built: new Date().toISOString() },
    classes: Object.fromEntries(Object.entries(g.vocab.classes).map(([k, c]) => [k, { label: c.label ?? k, label_en: c.label_en, group: c.group ?? "other" }])),
    relations: Object.fromEntries(Object.entries(g.vocab.relations).map(([k, r]) => [k, { label: r.label ?? k, label_en: r.label_en }])),
    source_status: g.vocab.sourceStatus,
    nodes,
    edges: edges.map((e) => ({ s: e.s, p: e.p, o: e.o, label: g.relLabel(e.p), ...(e.note ? { note: e.note } : {}) })),
  };
}

export function statsJson(g: Graph, packId: string) {
  const st = packOrThrow(g, packId);
  return {
    pack: packId,
    title: st.raw.meta.title ?? packId,
    version: st.raw.meta.version ?? null,
    built: new Date().toISOString(),
    ...g.stats(packId),
    modules: st.raw.modules.map((m) => ({ file: m.file, module: m.module, nodes: m.nodes })),
    errors: st.counts.errors,
    warnings: st.counts.warnings,
  };
}

export interface DistPaths {
  dir: string;
  json: string;
  ttl: string;
  graph: string;
  stats: string;
  html: string;
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

export function writeDist(g: Graph, packId: string, dir: string): DistPaths {
  fs.mkdirSync(dir, { recursive: true });
  const paths: DistPaths = {
    dir,
    json: path.join(dir, `${packId}.json`),
    ttl: path.join(dir, `${packId}.ttl`),
    graph: path.join(dir, "graph.json"),
    stats: path.join(dir, "stats.json"),
    html: path.join(dir, "graph.html"),
  };
  const gj = graphJson(g, packId);
  writeAtomic(paths.json, JSON.stringify(packExport(g, packId), null, 1));
  writeAtomic(paths.ttl, toTurtle(g, packId));
  writeAtomic(paths.graph, JSON.stringify(gj, null, 1));
  writeAtomic(paths.stats, JSON.stringify(statsJson(g, packId), null, 1));
  writeAtomic(paths.html, viewerHtml(gj));
  return paths;
}
