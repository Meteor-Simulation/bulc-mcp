// YAML edits of user packs with the `yaml` Document API, so comments, key order and quoting of untouched parts survive.
// Every function works on in-memory files; the store validates the result before anything is written to disk.
// A file that is not loaded (not UTF-8, unreadable, too big, YAML errors) is never rewritten, and an edit never changes
// another node: values the edited node shares with others through YAML anchors are copied first.
import YAML, { isAlias, isMap, isScalar, isSeq, type Alias, type Document, type Node as YNode, type YAMLMap, type YAMLSeq } from "yaml";
import { fileErrorText, mayHoldId, META_MODULE_RE, YAML_FILE_RE, type SourceFile } from "./loader.js";
import { oneLine } from "./text.js";
import { OntologyError, type NodeDef, type RelItem } from "./types.js";

export const TO_STRING = { lineWidth: 0, flowCollectionPadding: false, indentSeq: true } as const;
/** Alias expansions allowed when an edited file is checked (as in the loader). */
const MAX_ALIAS_COUNT = 1000;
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

/** Refuse a file that is not loaded: it is never rewritten (its bytes would be lost). */
function refuseUnloaded(f: SourceFile): void {
  if (f.error) throw new OntologyError(`${oneLine(f.name)}: ${fileErrorText(f)} — nothing was written / 저장하지 않았습니다`);
}

function parse(f: SourceFile): Document {
  refuseUnloaded(f);
  const doc = YAML.parseDocument(f.text, { prettyErrors: false });
  if (doc.errors.length) throw new OntologyError(`${oneLine(f.name)} has YAML errors (${oneLine(doc.errors[0].message.split("\n")[0]).slice(0, 120)}) — fix the file by hand first / YAML 오류를 먼저 고치십시오`);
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
  return typeof v === "string" || typeof v === "number" ? String(v).trim() : undefined;
}

export interface Location {
  file: string;
  index: number;
}

/**
 * Find the definition of `id` in the pack's module files. A file that is not loaded (not UTF-8, unreadable, YAML errors)
 * and may hold the id stops the edit: writing the node elsewhere would define it twice once the file is fixed.
 */
export function locate(files: SourceFile[], id: string): Location | null {
  for (const f of files) {
    if (f.error) {
      if (mayHoldId(f, id))
        throw new OntologyError(`${oneLine(f.name)} may define ${id}, but ${fileErrorText(f)} — nothing was written; fix that file first / 그 파일을 먼저 고치십시오`);
      continue;
    }
    if (!f.text.includes(id) || META_MODULE_RE.test(f.text)) continue; // nodes in the meta file are ignored by the loader
    const doc = YAML.parseDocument(f.text, { prettyErrors: false });
    if (doc.errors.length)
      throw new OntologyError(`${oneLine(f.name)} has YAML errors and may define ${id} — fix the file by hand first; nothing was written / YAML 오류를 먼저 고치십시오`);
    const seq = nodesSeq(doc);
    if (!seq) continue;
    const i = seq.items.findIndex((it) => idOf(it) === id);
    if (i >= 0) return { file: f.name, index: i };
  }
  return null;
}

// ── anchors and aliases ──────────────────────────────────────────────
// A hand-written file may share a value between nodes: `source: &src {…}` on one node and `source: *src` on others.
// Editing one node in place would change all of them. Before an edit, the edited node gets its own copies of the values
// it refers to, and a value of the edited node that others refer to moves (with its anchor) to the first of them. No
// other node's value changes; the file's other text stays as it was. A check afterwards compares every other node.

/** A deep copy of a YAML node without anchors (aliases inside it are kept). */
function copyOf(node: YNode): YNode {
  const c = node.clone() as YNode;
  YAML.visit(c, (_k, n) => {
    if (n && typeof n === "object" && !isAlias(n) && "anchor" in n && (n as { anchor?: string }).anchor) delete (n as { anchor?: string }).anchor;
  });
  return c;
}

/** Give the node mapping its own copy of everything it shares with the rest of the document. */
function unshare(doc: Document, target: YAMLMap): void {
  const inside = new Set<unknown>();
  YAML.visit(target, (_k, n) => {
    inside.add(n);
  });
  const outsideUsers = new Map<YNode, Alias[]>();
  YAML.visit(doc, {
    Alias(_k, a) {
      if (inside.has(a)) return;
      const r = a.resolve(doc);
      if (r && inside.has(r)) {
        if (!outsideUsers.has(r)) outsideUsers.set(r, []);
        outsideUsers.get(r)!.push(a);
      }
    },
  });
  // aliases inside the edited node become copies of what they point to (while every anchor is still in place)
  let n = 0;
  YAML.visit(target, {
    Alias(_k, a) {
      if (++n > MAX_ALIAS_COUNT) throw new OntologyError("the node refers to too many shared values (YAML aliases) — edit the file by hand / 별칭이 너무 많습니다");
      const r = a.resolve(doc);
      return r ? copyOf(r) : undefined;
    },
  });
  // values of the edited node that others use: the first user gets a copy with the anchor, later users keep pointing to it
  if (!outsideUsers.size) return;
  const swap = new Map<Alias, YNode>();
  for (const [node, users] of outsideUsers) {
    const anchor = (node as { anchor?: string }).anchor;
    if (!anchor) continue;
    const copy = copyOf(node) as YNode & { anchor?: string };
    copy.anchor = anchor;
    swap.set(users[0], copy);
    delete (node as { anchor?: string }).anchor;
  }
  YAML.visit(doc, {
    Alias(_k, a) {
      return swap.get(a);
    },
  });
}

/** Values of everything in the file except node `skip` (top-level keys and the other nodes), for the check after an edit. */
function others(doc: Document, skip: number): string[] {
  let js: unknown;
  try {
    js = doc.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (err) {
    throw new OntologyError(`the file could not be turned into data (${oneLine((err as Error).message).slice(0, 100)}) — edit it by hand / 파일을 데이터로 읽을 수 없습니다`);
  }
  const o = (js && typeof js === "object" ? js : {}) as Record<string, unknown>;
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (k !== "nodes" || !Array.isArray(v)) out.push(`${k}=${JSON.stringify(v)}`);
    else v.forEach((x, i) => i !== skip && out.push(JSON.stringify(x)));
  }
  return out;
}

/**
 * Edit node `index` of a file: shared values are separated first, and the edit is refused when any other node (or a
 * top-level key) would change with it.
 */
function editNode(f: SourceFile, index: number, edit: (doc: Document, map: YAMLMap, seq: YAMLSeq) => void, removes = false): SourceFile {
  const doc = parse(f);
  const seq = nodesSeq(doc)!;
  const map = seq.items[index] as YAMLMap;
  const before = others(doc, index);
  unshare(doc, map);
  edit(doc, map, seq);
  const after = others(doc, removes ? -1 : index);
  if (before.length !== after.length || before.some((v, i) => v !== after[i]))
    throw new OntologyError(
      `${oneLine(f.name)}: this edit would also change other nodes that share values with it (YAML anchors / aliases) — nothing was written; give the node its own values by hand / 다른 노드와 값을 공유하고 있어 저장하지 않았습니다`,
    );
  return { ...f, text: str(doc) };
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

/**
 * Insert a new node or merge fields into the pack's existing definition of it. With `replace`, an existing definition
 * is replaced as a whole (in place, keeping its comment): fields not given are gone.
 */
export function upsertInFiles(files: SourceFile[], n: NodeDef, opts: { module?: string; packTitle: string; replace?: boolean }): EditResult {
  const loc = locate(files, n.id);
  if (loc) {
    const f = files.find((x) => x.name === loc.file)!;
    const edited = editNode(f, loc.index, (doc, map, seq) => {
      if (!opts.replace) return mergeInto(doc, map, n);
      const fresh = nodeMap(doc, n);
      fresh.commentBefore = map.commentBefore;
      fresh.comment = map.comment;
      seq.items[loc.index] = fresh;
    });
    return { files: replaceFile(files, edited), file: f.name, created: false };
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
  return { files: replaceFile(files, { ...f, text: str(doc) }), file: f.name, created: true };
}

/** Add one relation to the pack's definition of `from` (which must exist in these files). Returns null when it is already there. */
export function addRelInFiles(files: SourceFile[], from: string, r: RelItem): EditResult | null {
  const loc = locate(files, from);
  if (!loc) throw new OntologyError(`${from} is not defined in this pack`);
  const f = files.find((x) => x.name === loc.file)!;
  const doc = parse(f);
  const map = nodesSeq(doc)!.items[loc.index] as YAMLMap;
  const cur = map.get("rel", true);
  const have = isSeq(cur) ? cur : isAlias(cur) ? cur.resolve(doc) : undefined;
  if (isSeq(have) && have.items.some((x) => relKeyOf(isAlias(x) ? x.resolve(doc) : x) === relKey(r.type, r.target))) return null;
  const edited = editNode(f, loc.index, (d, m) => mergeInto(d, m, { id: from, rel: [r] }));
  return { files: replaceFile(files, edited), file: f.name, created: false };
}

export function removeNodeInFiles(files: SourceFile[], id: string): EditResult | null {
  const loc = locate(files, id);
  if (!loc) return null;
  const f = files.find((x) => x.name === loc.file)!;
  const edited = editNode(f, loc.index, (_doc, _map, seq) => void seq.delete(loc.index), true);
  return { files: replaceFile(files, edited), file: f.name, created: false };
}

export function removeRelInFiles(files: SourceFile[], from: string, type: string, to: string): (EditResult & { removed: number }) | null {
  const loc = locate(files, from);
  if (!loc) return null;
  const f = files.find((x) => x.name === loc.file)!;
  let removed = 0;
  const edited = editNode(f, loc.index, (doc, map) => {
    const cur = map.get("rel", true);
    if (!isSeq(cur)) return;
    const key = relKey(type, to);
    const before = cur.items.length;
    cur.items = cur.items.filter((x) => relKeyOf(x) !== key);
    removed = before - cur.items.length;
    if (removed && !cur.items.length) map.delete("rel"); // no empty `rel: []` left behind
    void doc;
  });
  if (!removed) return { files, file: f.name, created: false, removed: 0 };
  return { files: replaceFile(files, edited), file: f.name, created: false, removed };
}

/** Set meta.id in a meta file (used when a pack is imported under another id). */
export function setMetaId(f: SourceFile, id: string): SourceFile {
  const doc = parse(f);
  const meta = doc.get("meta", true);
  if (isMap(meta)) meta.set("id", id);
  else doc.set("meta", doc.createNode({ id }));
  return { ...f, text: str(doc) };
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
  /** Other meta keys to keep (owner, license, description_en, created …), e.g. from an exported pack. */
  extra?: Record<string, unknown>;
}

/** Meta keys metaFileText writes itself. */
const META_KEYS = new Set(["id", "title", "title_en", "version", "created", "namespace", "prefix", "description", "requires", "check_kinds"]);

export function metaFileText(m: MetaInput, created: string): string {
  const doc = new YAML.Document({});
  doc.commentBefore = ` 00_meta.yaml — ${oneLine(m.title)}: 팩 메타 정보 / pack metadata (bulc-mcp)\n 클래스·관계를 적지 않으면 기본 팩의 어휘를 씁니다 / without classes or relations the base vocabulary is used`;
  doc.set("module", "meta");
  const meta: Record<string, unknown> = { id: m.id, title: m.title };
  if (m.title_en) meta.title_en = m.title_en;
  meta.version = m.version ?? "0.1.0";
  meta.created = typeof m.extra?.created === "string" ? m.extra.created : created;
  if (m.namespace) meta.namespace = m.namespace;
  if (m.prefix) meta.prefix = m.prefix;
  if (m.description) meta.description = m.description;
  if (m.requires?.length) meta.requires = m.requires;
  for (const [k, v] of Object.entries(m.extra ?? {})) if (!META_KEYS.has(k) && v !== undefined) meta[k] = v;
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
