// YAML edits of user packs with the `yaml` Document API, so comments, key order and quoting of untouched parts survive.
// Every function works on in-memory files; the store validates the result before anything is written to disk.
import YAML, { isMap, isScalar, isSeq, type Document, type Node as YNode, type YAMLMap, type YAMLSeq } from "yaml";
import { YAML_FILE_RE, type SourceFile } from "./loader.js";
import { OntologyError, type NodeDef, type RelItem } from "./types.js";

export const TO_STRING = { lineWidth: 0, flowCollectionPadding: false, indentSeq: true } as const;
/** `module: meta` at the top level of a file. */
const META_MODULE_RE = /^module:\s*["']?meta["']?\s*(#.*)?$/m;
/** Longest module slug used in a new file name (keeps paths well under the Windows limit). */
const MAX_MODULE_SLUG = 60;

/** File-name number for well-known module names; other modules get 80. */
const MODULE_ORDER: Record<string, string> = {
  meta: "00",
  regulations: "10",
  literature: "11",
  papers: "11",
  product: "20",
  products: "20",
  systems_components: "20",
  phenomena: "21",
  terms: "22",
  expert: "22",
  rules: "30",
  spaces: "31",
  configs: "40",
  bulc: "40",
  cases: "60",
  added: "90",
};

export const moduleSlug = (m: string) =>
  m
    .trim()
    .replace(YAML_FILE_RE, "")
    .replace(/^\d+_/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_MODULE_SLUG)
    .replace(/_+$/, "") || "added";

function parse(f: SourceFile): Document {
  const doc = YAML.parseDocument(f.text, { prettyErrors: false });
  if (doc.errors.length) throw new OntologyError(`${f.name} has YAML errors (${doc.errors[0].message.split("\n")[0]}) — fix the file by hand first / YAML 오류를 먼저 고치십시오`);
  return doc;
}

const str = (d: Document) => d.toString(TO_STRING);

function nodesSeq(doc: Document): YAMLSeq | null {
  const s = doc.get("nodes", true);
  return isSeq(s) ? s : null;
}

function idOf(item: unknown): string | undefined {
  if (!isMap(item)) return undefined;
  const v = item.get("id");
  return v === undefined || v === null ? undefined : String(v).trim();
}

export interface Location {
  file: string;
  index: number;
}

/** Find the definition of `id` in the pack's module files. */
export function locate(files: SourceFile[], id: string): Location | null {
  for (const f of files) {
    if (!f.text.includes(id) || META_MODULE_RE.test(f.text)) continue; // nodes in the meta file are ignored by the loader
    const doc = YAML.parseDocument(f.text, { prettyErrors: false });
    if (doc.errors.length) continue;
    const seq = nodesSeq(doc);
    if (!seq) continue;
    const i = seq.items.findIndex((it) => idOf(it) === id);
    if (i >= 0) return { file: f.name, index: i };
  }
  return null;
}

function quoted(doc: Document, v: string): YNode {
  const n = doc.createNode(v);
  if (isScalar(n)) n.type = "QUOTE_DOUBLE";
  return n;
}

function relNode(doc: Document, r: RelItem): YNode {
  return r.note ? doc.createNode({ type: r.type, target: r.target, note: r.note }, { flow: true }) : doc.createNode([r.type, r.target], { flow: true });
}

function propsNode(doc: Document, props: Record<string, unknown>): YNode {
  const map = doc.createNode({}) as YAMLMap;
  for (const [k, v] of Object.entries(props)) {
    const flow = typeof v === "object" && v !== null;
    map.set(k, typeof v === "string" && k === "statement" ? quoted(doc, v) : doc.createNode(v, { flow }));
  }
  return map;
}

/** A node mapping in the conventional key order. */
export function nodeMap(doc: Document, n: NodeDef): YAMLMap {
  const map = doc.createNode({}) as YAMLMap;
  map.set("id", n.id);
  if (n.class) map.set("class", n.class);
  if (n.label) map.set("label", quoted(doc, n.label));
  if (n.label_en) map.set("label_en", quoted(doc, n.label_en));
  if (n.aliases?.length) map.set("aliases", doc.createNode(n.aliases, { flow: true }));
  if (n.summary) map.set("summary", quoted(doc, n.summary));
  if (n.props && Object.keys(n.props).length) map.set("props", propsNode(doc, n.props));
  if (n.source && Object.keys(n.source).length) map.set("source", doc.createNode(n.source, { flow: true }));
  if (n.rel?.length) {
    const seq = doc.createNode([]) as YAMLSeq;
    for (const r of n.rel) seq.add(relNode(doc, r));
    map.set("rel", seq);
  }
  return map;
}

const relKey = (type: unknown, target: unknown) => `${String(type)}\u0000${String(target)}`;

function relKeyOf(item: unknown): string | null {
  if (isSeq(item)) return relKey(item.get(0), item.get(1));
  if (isMap(item)) return relKey(item.get("type"), item.get("target"));
  return null;
}

/** Merge given fields into an existing node mapping: scalars and source replace, props merge, aliases and rel are added. */
function mergeInto(doc: Document, map: YAMLMap, n: NodeDef): void {
  if (n.class) map.set("class", n.class);
  if (n.label) map.set("label", quoted(doc, n.label));
  if (n.label_en) map.set("label_en", quoted(doc, n.label_en));
  if (n.summary) map.set("summary", quoted(doc, n.summary));
  if (n.aliases?.length) {
    const cur = map.get("aliases", true);
    if (isSeq(cur)) {
      const have = new Set(cur.items.map((x) => String(isScalar(x) ? x.value : x)));
      for (const a of n.aliases) if (!have.has(a)) cur.add(doc.createNode(a));
    } else map.set("aliases", doc.createNode(n.aliases, { flow: true }));
  }
  if (n.props && Object.keys(n.props).length) {
    const cur = map.get("props", true);
    if (isMap(cur)) {
      for (const [k, v] of Object.entries(n.props)) cur.set(k, typeof v === "string" && k === "statement" ? quoted(doc, v) : doc.createNode(v, { flow: typeof v === "object" && v !== null }));
    } else map.set("props", propsNode(doc, n.props));
  }
  if (n.source && Object.keys(n.source).length) {
    // given source fields merge into the existing source (e.g. adding a url keeps title and status)
    const cur = map.get("source", true);
    if (isMap(cur)) for (const [k, v] of Object.entries(n.source)) cur.set(k, doc.createNode(v));
    else map.set("source", doc.createNode(n.source, { flow: true }));
  }
  if (n.rel?.length) {
    const cur = map.get("rel", true);
    if (isSeq(cur)) {
      const have = new Set(cur.items.map(relKeyOf));
      for (const r of n.rel) if (!have.has(relKey(r.type, r.target))) cur.add(relNode(doc, r));
    } else {
      const seq = doc.createNode([]) as YAMLSeq;
      for (const r of n.rel) seq.add(relNode(doc, r));
      map.set("rel", seq);
    }
  }
}

/** Pick (or name) the module file for new nodes. */
export function moduleFileFor(files: SourceFile[], module: string | undefined): { name: string; module: string; exists: boolean } {
  const want = module?.trim() || "added";
  const bare = want.replace(YAML_FILE_RE, "");
  for (const f of files) {
    if (f.name === want || f.name.replace(YAML_FILE_RE, "") === bare) return { name: f.name, module: moduleNameOf(f), exists: true };
  }
  const slug = moduleSlug(want);
  for (const f of files) if (moduleNameOf(f) === slug) return { name: f.name, module: slug, exists: true };
  const num = /^\d\d_/.test(bare) ? bare.slice(0, 3) : `${Object.hasOwn(MODULE_ORDER, slug) ? MODULE_ORDER[slug] : "80"}_`;
  return { name: `${num}${slug}.yaml`, module: slug, exists: false };
}

function moduleNameOf(f: SourceFile): string {
  const m = /^module:\s*["']?([A-Za-z0-9_-]+)/m.exec(f.text);
  return m ? m[1] : moduleSlug(f.name);
}

export function newModuleText(name: string, module: string, packTitle: string): string {
  return `# ${name} — ${packTitle}: ${module} (bulc-mcp)\nmodule: ${module}\nnodes: []\n`;
}

function replaceFile(files: SourceFile[], f: SourceFile): SourceFile[] {
  const out = files.filter((x) => x.name !== f.name);
  out.push(f);
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export interface EditResult {
  files: SourceFile[];
  file: string;
  created: boolean;
}

/** Insert a new node or merge fields into the pack's existing definition of it. */
export function upsertInFiles(files: SourceFile[], n: NodeDef, opts: { module?: string; packTitle: string }): EditResult {
  const loc = locate(files, n.id);
  if (loc) {
    const f = files.find((x) => x.name === loc.file)!;
    const doc = parse(f);
    mergeInto(doc, nodesSeq(doc)!.items[loc.index] as YAMLMap, n);
    return { files: replaceFile(files, { name: f.name, text: str(doc) }), file: f.name, created: false };
  }
  const target = moduleFileFor(files, opts.module);
  const f = target.exists ? files.find((x) => x.name === target.name)! : { name: target.name, text: newModuleText(target.name, target.module, opts.packTitle) };
  const doc = parse(f);
  let seq = nodesSeq(doc);
  if (!seq) {
    seq = doc.createNode([]) as YAMLSeq;
    doc.set("nodes", seq);
  }
  seq.flow = false;
  seq.add(nodeMap(doc, n));
  return { files: replaceFile(files, { name: f.name, text: str(doc) }), file: f.name, created: true };
}

/** Add one relation to the pack's definition of `from` (which must exist in these files). Returns null when it is already there. */
export function addRelInFiles(files: SourceFile[], from: string, r: RelItem): EditResult | null {
  const loc = locate(files, from);
  if (!loc) throw new OntologyError(`${from} is not defined in this pack`);
  const f = files.find((x) => x.name === loc.file)!;
  const doc = parse(f);
  const map = nodesSeq(doc)!.items[loc.index] as YAMLMap;
  const cur = map.get("rel", true);
  if (isSeq(cur) && cur.items.some((x) => relKeyOf(x) === relKey(r.type, r.target))) return null;
  mergeInto(doc, map, { id: from, rel: [r] });
  return { files: replaceFile(files, { name: f.name, text: str(doc) }), file: f.name, created: false };
}

export function removeNodeInFiles(files: SourceFile[], id: string): EditResult | null {
  const loc = locate(files, id);
  if (!loc) return null;
  const f = files.find((x) => x.name === loc.file)!;
  const doc = parse(f);
  nodesSeq(doc)!.delete(loc.index);
  return { files: replaceFile(files, { name: f.name, text: str(doc) }), file: f.name, created: false };
}

export function removeRelInFiles(files: SourceFile[], from: string, type: string, to: string): (EditResult & { removed: number }) | null {
  const loc = locate(files, from);
  if (!loc) return null;
  const f = files.find((x) => x.name === loc.file)!;
  const doc = parse(f);
  const map = nodesSeq(doc)!.items[loc.index] as YAMLMap;
  const cur = map.get("rel", true);
  if (!isSeq(cur)) return { files, file: f.name, created: false, removed: 0 };
  const key = relKey(type, to);
  const before = cur.items.length;
  cur.items = cur.items.filter((x) => relKeyOf(x) !== key);
  const removed = before - cur.items.length;
  if (!removed) return { files, file: f.name, created: false, removed: 0 };
  return { files: replaceFile(files, { name: f.name, text: str(doc) }), file: f.name, created: false, removed };
}

/** Set meta.id in a meta file (used when a pack is imported under another id). */
export function setMetaId(f: SourceFile, id: string): SourceFile {
  const doc = parse(f);
  const meta = doc.get("meta", true);
  if (isMap(meta)) meta.set("id", id);
  else doc.set("meta", doc.createNode({ id }));
  return { name: f.name, text: str(doc) };
}

export interface MetaInput {
  id: string;
  title: string;
  title_en?: string;
  description?: string;
  namespace?: string;
  prefix?: string;
  version?: string;
  requires?: string[];
  classes?: Record<string, unknown>;
  relations?: Record<string, unknown>;
  source_status?: Record<string, string>;
  /** Extra non-machine check kinds the pack declares. */
  check_kinds?: string[];
}

export function metaFileText(m: MetaInput, created: string): string {
  const doc = new YAML.Document({});
  doc.commentBefore = ` 00_meta.yaml — ${m.title}: 팩 메타 정보 / pack metadata (bulc-mcp)\n 클래스·관계를 적지 않으면 기본 팩의 어휘를 씁니다 / without classes or relations the base vocabulary is used`;
  doc.set("module", "meta");
  const meta: Record<string, unknown> = { id: m.id, title: m.title };
  if (m.title_en) meta.title_en = m.title_en;
  meta.version = m.version ?? "0.1.0";
  meta.created = created;
  if (m.namespace) meta.namespace = m.namespace;
  if (m.prefix) meta.prefix = m.prefix;
  if (m.description) meta.description = m.description;
  if (m.requires?.length) meta.requires = m.requires;
  const metaNode = doc.createNode({}) as YAMLMap;
  for (const [k, v] of Object.entries(meta)) metaNode.set(k, typeof v === "string" && (k === "title" || k === "title_en" || k === "description") ? quoted(doc, v) : doc.createNode(v, { flow: Array.isArray(v) }));
  doc.set("meta", metaNode);
  const block = (key: string, value: Record<string, unknown> | undefined) => {
    if (!value || !Object.keys(value).length) return;
    const map = doc.createNode({}) as YAMLMap;
    for (const [k, v] of Object.entries(value)) map.set(k, doc.createNode(v, { flow: typeof v === "object" && v !== null }));
    doc.set(key, map);
  };
  block("classes", m.classes);
  block("relations", m.relations);
  block("source_status", m.source_status);
  if (m.check_kinds?.length) doc.set("check_kinds", doc.createNode(m.check_kinds, { flow: true }));
  return str(doc);
}

/** Module file text for imported nodes. */
export function moduleText(name: string, module: string, nodes: NodeDef[], header: string): string {
  const doc = new YAML.Document({});
  doc.commentBefore = ` ${name} — ${header}`;
  doc.set("module", module);
  const seq = doc.createNode([]) as YAMLSeq;
  for (const n of nodes) seq.add(nodeMap(doc, n));
  doc.set("nodes", seq);
  return str(doc);
}
