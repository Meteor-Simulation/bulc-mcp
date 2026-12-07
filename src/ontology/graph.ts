// Layered graph of all loaded packs + the queries (search, describe, neighbors, path, rules_for, stats).
// Search scoring, neighbours, shortest path and the up/down space hierarchy of rules_for follow the reference query library.
import { oneLine } from "./text.js";
import { checkRuleParams, cloneVocabulary, emptyVocabulary, has, mergeVocabulary, validateNodeDef, type Refs } from "./validate.js";
import {
  HIERARCHY_RELS,
  ID_RE,
  OntologyError,
  SEVERITY_RANK,
  SPACE_CLASSES,
  type Edge,
  type GraphNode,
  type Issue,
  type PackNode,
  type RawPack,
  type Vocabulary,
} from "./types.js";

export interface PackState {
  raw: RawPack;
  /** Vocabulary as it stands after this pack (used to validate it). */
  vocab: Vocabulary;
  issues: Issue[];
  /** Ids this pack defines (first definition or overlay). */
  nodeIds: string[];
  /** Relations this pack states. */
  edges: Edge[];
  /** Ids this pack defines first (not overlays). */
  ownIds: Set<string>;
  /** Nodes this pack overlays: the packs that defined them before, and the rule props it changes. */
  overlays: Map<string, OverlayInfo>;
}

export interface OverlayInfo {
  /** Packs that defined the node before this one (base first). */
  base: string[];
  /** DesignRule props (statement, params, severity, check) this overlay changes. */
  rule_changes: string[];
  /** The overlay changes rule props and brings no source: the merged rule counts as draft. */
  unsourced: boolean;
}

/**
 * User packs in load order: a pack comes after the user packs named in its meta.requires; otherwise by id.
 * A requires cycle is broken at the pack with the smallest id (warning `requires_cycle`).
 */
export function orderUserPacks(raws: RawPack[], extra: Map<string, Issue[]>): RawPack[] {
  const sorted = [...raws].sort((a, b) => cmp(a.id, b.id));
  const ids = new Set(sorted.map((r) => r.id));
  const deps = new Map(sorted.map((r) => [r.id, (Array.isArray(r.meta.requires) ? r.meta.requires.map(String) : []).filter((d) => ids.has(d) && d !== r.id)]));
  const done = new Set<string>();
  const out: RawPack[] = [];
  while (out.length < sorted.length) {
    let next = sorted.find((r) => !done.has(r.id) && deps.get(r.id)!.every((d) => done.has(d)));
    if (!next) {
      next = sorted.find((r) => !done.has(r.id))!;
      const waiting = deps.get(next.id)!.filter((d) => !done.has(d));
      extra.set(next.id, [
        ...(extra.get(next.id) ?? []),
        {
          pack: next.id,
          file: next.metaFile ?? undefined,
          level: "warning",
          code: "requires_cycle",
          message: `meta.requires forms a cycle with ${waiting.join(", ")} — '${next.id}' loads first; remove one of the requirements / requires 순환`,
        },
      ]);
    }
    done.add(next.id);
    out.push(next);
  }
  return out;
}

const norm = (s: unknown): string => String(s ?? "").normalize("NFC").toLowerCase();

/** Question words that carry no search meaning ("스키핑이 뭐야", "what is skipping"); dropped while other words remain. */
const STOP_WORDS = new Set([
  "뭐야", "뭐지", "뭔가요", "뭐예요", "뭐에요", "뭐", "무엇", "무엇인가", "무엇인가요", "무엇입니까", "알려줘", "알려주세요", "알려", "주세요",
  "설명", "설명해줘", "설명해", "어떻게", "왜", "있어", "있나요", "대해", "대해서", "관한", "관해", "관련",
  "what", "is", "are", "the", "about", "explain", "tell", "me",
]);

/** Korean particles / endings that may trail a search word ("스키핑이", "헤드의", "배관으로는"); longest first. */
const PARTICLES = [
  "이라는", "에서는", "으로는", "이에요", "입니다", "이란", "이라", "에서", "에게", "으로", "로는", "이야", "예요", "이다", "까지", "부터", "보다", "처럼", "하고",
  "은", "는", "이", "가", "을", "를", "의", "에", "와", "과", "도", "만", "로", "야", "란",
];
const HANGUL_END = /[가-힣]$/;

/** The word and, for a Korean word, the word without one trailing particle (at least two characters remain). */
function wordForms(t: string): string[] {
  const forms = [t];
  if (!HANGUL_END.test(t)) return forms;
  for (const p of PARTICLES) if (t.endsWith(p) && t.length - p.length >= 2) forms.push(t.slice(0, -p.length));
  return forms;
}

/** Props of a DesignRule that decide what the rule demands. */
const RULE_KEYS = ["statement", "params", "severity", "check"] as const;

/** Relations that describe structure rather than reasoning — slightly more expensive in path search. */
const STRUCTURAL = new Set(["applies_to", "part_of", "located_in", "produced_by", "has_component", "measures", "records", "uses_template"]);
/** Standards/data nodes generated from the knowledge — path search prefers to explain through knowledge nodes. */
const DOCUMENT_SIDE = new Set(["RecommendedConfig", "InspectionItem", "InspectionProcedure", "DataItem", "CodeSet", "Metric", "TestScenario", "Criterion", "Template", "Document", "PoC"]);

export interface SearchHit {
  id: string;
  class: string;
  label: string;
  label_en?: string;
  score: number;
  matched: number;
  status?: string;
  packs: string[];
  summary?: string;
}

export interface RuleEntry {
  id: string;
  label: string;
  label_en?: string;
  statement?: string;
  params: Record<string, unknown>;
  severity?: string;
  check: string | null;
  bulc_tools: string[];
  bulc_rules: string[];
  via: string[];
  scope: "self" | "parent" | "child";
  basis: { id: string; label: string; class?: string; status?: string }[];
  status?: string;
  packs: string[];
  /** User (non-built-in) packs among `packs`: an overlay or a user rule. */
  user_packs: string[];
}

export interface RulesFor {
  targets: { id: string; label: string; class: string }[];
  scope_up: string[];
  scope_down: string[];
  rules: RuleEntry[];
}

export interface Hop {
  from: string;
  to: string;
  p: string;
  label: string;
  dir: "out" | "in";
  s: string;
  o: string;
  note?: string;
}

export interface NeighborItem {
  depth: number;
  from: string;
  dir: "out" | "in";
  p: string;
  id: string;
  label: string;
  class: string;
}

export class Graph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: Edge[] = [];
  readonly out = new Map<string, Edge[]>();
  readonly inc = new Map<string, Edge[]>();
  readonly packs: PackState[] = [];
  vocab: Vocabulary = emptyVocabulary();

  /**
   * Layer the packs: built-in packs in the given (folder) order, then user packs ordered by meta.requires (a pack loads
   * after the user packs it requires), ties by id.
   */
  static build(input: RawPack[], refs: Refs): Graph {
    const g = new Graph();
    let vocab = emptyVocabulary();
    const edgeKey = new Map<string, Edge>();
    const extra = new Map<string, Issue[]>();
    const raws = [...input.filter((r) => r.builtin), ...orderUserPacks(input.filter((r) => !r.builtin), extra)];
    // where each id is fully defined (class + label): lets a stub that points at a later pack get a clear error
    const fullDefs = new Map<string, number[]>();
    raws.forEach((r, i) => {
      for (const n of r.nodes) if (n.class && n.label) fullDefs.set(n.id, [...(fullDefs.get(n.id) ?? []), i]);
    });
    raws.forEach((raw, index) => {
      const issues: Issue[] = [...raw.readIssues, ...(extra.get(raw.id) ?? [])];
      vocab = cloneVocabulary(vocab);
      mergeVocabulary(vocab, raw, issues);
      const state: PackState = { raw, vocab, issues, nodeIds: [], edges: [], ownIds: new Set(), overlays: new Map() };
      const seen = new Map<string, PackNode>();
      for (const n of raw.nodes) {
        const at = { pack: raw.id, file: n.file, line: n.line, id: n.id };
        const dup = seen.get(n.id);
        if (dup) {
          issues.push({ ...at, level: "error", code: "duplicate_id", message: `duplicate id in this pack (first in ${dup.file}${dup.line ? `:${dup.line}` : ""}) / 팩 안에서 id 중복` });
          continue;
        }
        seen.set(n.id, n);
        const prev = g.nodes.get(n.id);
        if (!prev && (!n.class || !n.label)) {
          const later = (fullDefs.get(n.id) ?? []).find((i) => i > index);
          if (later !== undefined) {
            issues.push({
              ...at,
              level: "error",
              code: "later_pack",
              message: `${n.id} is defined in pack '${raws[later].id}', which loads after '${raw.id}' — add '${raws[later].id}' to meta.requires of '${raw.id}' (then this definition overlays it) / 나중에 읽히는 팩의 노드입니다. meta.requires 에 추가하십시오`,
            });
            continue;
          }
        }
        const found = validateNodeDef(n, vocab, { pack: raw.id, file: n.file, line: n.line, baseClass: prev?.class }, refs);
        issues.push(...found);
        if (found.some((i) => i.level === "error" && (i.code === "bad_id" || i.code === "unknown_class" || i.code === "overlay_class" || i.code === "prefix_mismatch"))) continue;
        if (prev) {
          // a rule whose statement / params / severity / check changes must not keep the status of its original source
          const ruleChanges =
            prev.class === "DesignRule" && n.props ? RULE_KEYS.filter((k) => Object.hasOwn(n.props!, k) && JSON.stringify(n.props![k]) !== JSON.stringify(prev.props[k])) : [];
          state.overlays.set(n.id, { base: [...prev.packs], rule_changes: [...ruleChanges], unsourced: ruleChanges.length > 0 && !n.source });
          issues.push({
            ...at,
            level: "warning",
            code: "overlay",
            message: `overlays ${n.id} of pack ${prev.packs.join(" + ")}${ruleChanges.length ? ` — changes ${ruleChanges.join(", ")}` : ""} / 기존 노드를 덮어씁니다(overlay)`,
          });
          if (n.label) prev.label = n.label;
          if (n.label_en) prev.label_en = n.label_en;
          if (n.summary) prev.summary = n.summary;
          if (n.source) prev.source = { ...n.source };
          else if (ruleChanges.length) {
            prev.source = {
              ...prev.source,
              status: "draft",
              note: `${ruleChanges.join(", ")} changed by pack '${raw.id}' without a source of its own — effective status draft / 출처 없이 바뀐 규칙이라 초안으로 봅니다`,
            };
            issues.push({
              ...at,
              level: "warning",
              code: "overlay_unsourced",
              message: `changes ${ruleChanges.join(", ")} of ${n.id} without a source — the rule now counts as draft; add source {title, ref, status} / 출처 없이 규칙을 바꾸면 초안으로 취급됩니다`,
            });
          }
          if (n.props) prev.props = { ...prev.props, ...n.props };
          for (const a of n.aliases ?? []) if (!prev.aliases.includes(a)) prev.aliases.push(a);
          prev.packs.push(raw.id);
        } else {
          g.nodes.set(n.id, {
            id: n.id,
            class: n.class!,
            label: n.label ?? n.id,
            ...(n.label_en ? { label_en: n.label_en } : {}),
            aliases: [...(n.aliases ?? [])],
            ...(n.summary ? { summary: n.summary } : {}),
            props: { ...(n.props ?? {}) },
            source: { ...(n.source ?? {}) },
            packs: [raw.id],
            module: n.module,
          });
          state.ownIds.add(n.id);
        }
        state.nodeIds.push(n.id);
        for (const r of n.rel ?? []) {
          if (!has(vocab.relations, r.type) || !ID_RE.test(r.target) || r.target === n.id) continue;
          const key = `${n.id}\u0000${r.type}\u0000${r.target}`;
          const e = edgeKey.get(key);
          if (e) {
            if (r.note && !e.note) e.note = r.note;
            continue;
          }
          const edge: Edge = { s: n.id, p: r.type, o: r.target, ...(r.note ? { note: r.note } : {}), pack: raw.id };
          edgeKey.set(key, edge);
          state.edges.push(edge);
          g.edges.push(edge);
        }
      }
      g.packs.push(state);
    });
    g.vocab = vocab;
    const byPack = new Map(g.packs.map((p) => [p.raw.id, p]));
    for (const e of g.edges) {
      if (!g.nodes.has(e.o)) {
        e.dangling = true;
        const st = byPack.get(e.pack)!;
        const src = st.raw.nodes.find((n) => n.id === e.s);
        st.issues.push({
          pack: e.pack,
          file: src?.file,
          line: src?.line,
          id: e.s,
          level: "warning",
          code: "dangling",
          message: `${e.p} → ${e.o}: target is defined in no loaded pack / 대상 노드가 어느 팩에도 없습니다`,
        });
      }
      if (!g.out.has(e.s)) g.out.set(e.s, []);
      g.out.get(e.s)!.push(e);
      if (!e.dangling) {
        if (!g.inc.has(e.o)) g.inc.set(e.o, []);
        g.inc.get(e.o)!.push(e);
      }
    }
    // machine checks need their params (merged view; reported to the last pack that touched the rule)
    for (const n of g.nodes.values()) {
      if (n.class !== "DesignRule") continue;
      const last = byPack.get(n.packs[n.packs.length - 1])!;
      const def = last.raw.nodes.find((x) => x.id === n.id);
      const issue = checkRuleParams(n.id, n.props, { pack: last.raw.id, file: def?.file });
      if (issue) last.issues.push(issue);
    }
    return g;
  }

  // ── helpers ─────────────────────────────────────────────────────────
  pack(id: string): PackState | undefined {
    return this.packs.find((p) => p.raw.id === id);
  }

  classLabel(c: string): string {
    return this.vocab.classes[c]?.label ?? c;
  }

  relLabel(p: string): string {
    return this.vocab.relations[p]?.label ?? p;
  }

  relLabelEn(p: string): string {
    return this.vocab.relations[p]?.label_en ?? p.replace(/_/g, " ");
  }

  label(id: string): string {
    return this.nodes.get(id)?.label ?? "(정의되지 않음 / not defined)";
  }

  statusText(status: string | undefined): string {
    return status ? (this.vocab.sourceStatus[status] ?? "") : "";
  }

  /**
   * Exact id, case-insensitive id, exact label / label_en, alias → id. When a name matches several nodes, the
   * classes in `prefer` win (e.g. SpaceType / InstallCondition for rules_for); otherwise an error lists the candidates.
   */
  resolve(key: string, prefer?: readonly string[]): string {
    const k = String(key ?? "").trim();
    if (!k) throw new OntologyError("node id or label is required / 노드 id 나 이름이 필요합니다");
    if (this.nodes.has(k)) return k;
    const low = norm(k);
    const tiers: string[][] = [[], [], []];
    for (const n of this.nodes.values()) {
      if (n.id.toLowerCase() === low) tiers[0].push(n.id);
      else if (norm(n.label) === low || (n.label_en && norm(n.label_en) === low)) tiers[1].push(n.id);
      else if (n.aliases.some((a) => norm(a) === low)) tiers[2].push(n.id);
    }
    const ambiguous = (ids: string[]) =>
      new OntologyError(
        `'${oneLine(k)}' 는 여러 노드와 일치합니다 / '${oneLine(k)}' matches ${ids.length} nodes: ${ids
          .slice(0, 12)
          .map((id) => `${id} (${oneLine(this.nodes.get(id)!.label)}, ${this.nodes.get(id)!.class})`)
          .join(", ")} — give the id / id 로 지정하십시오`,
      );
    if (prefer?.length) {
      for (const t of tiers) {
        const p = t.filter((id) => prefer.includes(this.nodes.get(id)!.class));
        if (p.length === 1) return p[0];
        if (p.length > 1) throw ambiguous(p);
      }
    }
    for (const t of tiers) {
      if (t.length === 1) return t[0];
      if (t.length > 1) throw ambiguous(t);
    }
    const near = this.search(k, { limit: 3 }).hits;
    throw new OntologyError(
      `'${oneLine(k)}' 노드가 없습니다 / no node '${oneLine(k)}'.` +
        (near.length ? ` 가장 가까운 노드 / closest: ${near.map((h) => `${h.id} (${oneLine(h.label)})`).join(", ")}` : " bulc_onto_search 로 찾아보세요 / try bulc_onto_search."),
    );
  }

  classFilter(cls: string | undefined): string | undefined {
    if (!cls) return undefined;
    const c = cls.trim().replace(/:$/, "");
    const byName = Object.keys(this.vocab.classes).find((n) => n.toLowerCase() === c.toLowerCase());
    if (byName) return byName;
    const byPrefix = this.vocab.prefixClass.get(c.toUpperCase());
    if (byPrefix) return byPrefix;
    throw new OntologyError(`unknown class '${cls}' — use a class name or prefix: ${Object.entries(this.vocab.classes).map(([n, d]) => `${n} (${d.prefix})`).join(", ")} / 알 수 없는 클래스`);
  }

  // ── search ──────────────────────────────────────────────────────────
  search(query: string, opts: { cls?: string; pack?: string; status?: string; limit?: number } = {}): { hits: SearchHit[]; mode: "and" | "or"; total: number } {
    const words = norm(query)
      .split(/[\s?!,;()"“”‘’]+/)
      .map((w) => w.replace(/\.+$/, ""))
      .filter(Boolean);
    const meaningful = words.filter((w) => !STOP_WORDS.has(w));
    const toks = meaningful.length ? meaningful : words;
    const forms = toks.map(wordForms);
    const limit = opts.limit ?? 10;
    if (!toks.length) return { hits: [], mode: "and", total: 0 };
    const wantCls = this.classFilter(opts.cls);
    const scored: SearchHit[] = [];
    for (const n of this.nodes.values()) {
      if (wantCls && n.class !== wantCls) continue;
      if (opts.pack && !n.packs.includes(opts.pack)) continue;
      if (opts.status && n.source.status !== opts.status) continue;
      const p = n.props;
      const aliasList = [...n.aliases, ...(Array.isArray(p.aliases) ? p.aliases : []), ...(Array.isArray(p.a_k_a) ? p.a_k_a : [])];
      const f = {
        id: n.id.toLowerCase(),
        label: norm(n.label),
        label_en: norm(n.label_en),
        aliases: norm(aliasList.join(" ")),
        summary: norm(n.summary),
        statement: norm(p.statement),
      };
      let score = 0;
      let matched = 0;
      for (const tf of forms) {
        let s = 0;
        // the word as typed first; a Korean word without its trailing particle only when the word itself is not found
        for (const t of tf) {
          if (f.id === t || f.label === t) s += 100;
          if (f.label_en === t) s += 60;
          if (f.id.includes(t)) s += 30;
          if (f.label.includes(t)) s += (f.label.startsWith(t) ? 40 : 25) + Math.floor((15 * t.length) / Math.max(f.label.length, 1));
          if (f.aliases.includes(t)) s += 20;
          if (f.label_en.includes(t)) s += 12;
          if (f.statement.includes(t)) s += 6;
          if (f.summary.includes(t)) s += 5 + Math.min(f.summary.split(t).length - 1, 3);
          if (s) break;
        }
        if (s) matched++;
        score += s;
      }
      if (score)
        scored.push({
          id: n.id,
          class: n.class,
          label: n.label,
          ...(n.label_en ? { label_en: n.label_en } : {}),
          score,
          matched,
          ...(n.source.status ? { status: n.source.status } : {}),
          packs: n.packs,
          ...(n.summary ? { summary: n.summary } : {}),
        });
    }
    let hits = scored.filter((h) => h.matched === toks.length);
    let mode: "and" | "or" = "and";
    if (!hits.length && toks.length > 1) {
      hits = scored;
      mode = "or";
    }
    hits.sort((a, b) => b.matched - a.matched || b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { hits: hits.slice(0, limit), mode, total: hits.length };
  }

  // ── describe ────────────────────────────────────────────────────────
  describe(key: string) {
    const id = this.resolve(key);
    const n = this.nodes.get(id)!;
    const group = (edges: Edge[], dir: "out" | "in") => {
      const map = new Map<string, { p: string; label: string; label_en: string; items: { id: string; label: string; class?: string; note?: string; dangling?: boolean; pack: string }[] }>();
      for (const e of edges) {
        const other = dir === "out" ? e.o : e.s;
        if (!map.has(e.p)) map.set(e.p, { p: e.p, label: this.relLabel(e.p), label_en: this.relLabelEn(e.p), items: [] });
        map.get(e.p)!.items.push({
          id: other,
          label: this.label(other),
          ...(this.nodes.get(other) ? { class: this.nodes.get(other)!.class } : {}),
          ...(e.note ? { note: e.note } : {}),
          ...(e.dangling ? { dangling: true } : {}),
          pack: e.pack,
        });
      }
      return [...map.values()];
    };
    return {
      id: n.id,
      class: n.class,
      class_label: this.classLabel(n.class),
      label: n.label,
      ...(n.label_en ? { label_en: n.label_en } : {}),
      aliases: n.aliases,
      ...(n.summary ? { summary: n.summary } : {}),
      props: n.props,
      source: n.source,
      status: n.source.status ?? null,
      status_text: this.statusText(n.source.status),
      packs: n.packs,
      module: n.module,
      out: group(this.out.get(id) ?? [], "out"),
      in: group(this.inc.get(id) ?? [], "in"),
    };
  }

  // ── neighbors ───────────────────────────────────────────────────────
  neighbors(key: string, depth = 1, rels?: string[]): { id: string; items: NeighborItem[] } {
    const id = this.resolve(key);
    const want = rels?.length ? new Set(rels) : null;
    const seen = new Set([id]);
    let frontier = [id];
    const items: NeighborItem[] = [];
    for (let d = 1; d <= depth; d++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of this.out.get(cur) ?? []) {
          if (e.dangling || (want && !want.has(e.p)) || seen.has(e.o)) continue;
          seen.add(e.o);
          next.push(e.o);
          items.push({ depth: d, from: cur, dir: "out", p: e.p, id: e.o, label: this.label(e.o), class: this.nodes.get(e.o)!.class });
        }
        for (const e of this.inc.get(cur) ?? []) {
          if ((want && !want.has(e.p)) || seen.has(e.s)) continue;
          seen.add(e.s);
          next.push(e.s);
          items.push({ depth: d, from: cur, dir: "in", p: e.p, id: e.s, label: this.label(e.s), class: this.nodes.get(e.s)!.class });
        }
      }
      frontier = next;
    }
    return { id, items };
  }

  // ── path ────────────────────────────────────────────────────────────
  /** Shortest path over relations in both directions (fewest hops; ties prefer reasoning relations). */
  path(fromKey: string, toKey: string, maxHops = 12): { from: string; to: string; hops: Hop[] } {
    const a = this.resolve(fromKey);
    const b = this.resolve(toKey);
    if (a === b) return { from: a, to: b, hops: [] };
    const best = new Map<string, number>([[a, 0]]);
    const prev = new Map<string, { node: string; e: Edge; dir: "out" | "in" }>();
    const heap = new MinHeap();
    heap.push(0, a);
    while (heap.size) {
      const [cost, cur] = heap.pop()!;
      if (cur === b) break;
      if (cost > (best.get(cur) ?? Infinity) || cost >= maxHops) continue;
      const steps: [Edge, string, "out" | "in"][] = [
        ...(this.out.get(cur) ?? []).filter((e) => !e.dangling).map((e): [Edge, string, "out" | "in"] => [e, e.o, "out"]),
        ...(this.inc.get(cur) ?? []).map((e): [Edge, string, "out" | "in"] => [e, e.s, "in"]),
      ];
      steps.sort((x, y) => cmp(x[1], y[1]) || cmp(x[0].p, y[0].p));
      for (const [e, nxt, dir] of steps) {
        const node = this.nodes.get(nxt);
        if (!node) continue;
        const c = cost + 1 + (STRUCTURAL.has(e.p) ? 0.05 : 0.001) + (nxt !== b && DOCUMENT_SIDE.has(node.class) ? 0.01 : 0);
        if (c < (best.get(nxt) ?? Infinity) - 1e-12) {
          best.set(nxt, c);
          prev.set(nxt, { node: cur, e, dir });
          heap.push(c, nxt);
        }
      }
    }
    if (!prev.has(b)) return { from: a, to: b, hops: [] };
    const hops: Hop[] = [];
    let cur = b;
    while (cur !== a) {
      const st = prev.get(cur)!;
      hops.push({ from: st.node, to: cur, p: st.e.p, label: this.relLabel(st.e.p), dir: st.dir, s: st.e.s, o: st.e.o, ...(st.e.note ? { note: st.e.note } : {}) });
      cur = st.node;
    }
    hops.reverse();
    return { from: a, to: b, hops };
  }

  // ── rules_for ───────────────────────────────────────────────────────
  /** The node and its containing spaces / conditions (located_in, part_of, is_a — transitively). */
  up(id: string): string[] {
    const seen = [id];
    const todo = [id];
    while (todo.length) {
      const cur = todo.pop()!;
      for (const e of this.out.get(cur) ?? []) {
        if (!HIERARCHY_RELS.has(e.p) || e.dangling || seen.includes(e.o)) continue;
        if (!SPACE_CLASSES.has(this.nodes.get(e.o)!.class)) continue;
        seen.push(e.o);
        todo.push(e.o);
      }
    }
    return seen;
  }

  /** Spaces and conditions inside a space (reverse of up). */
  down(id: string): string[] {
    const seen: string[] = [];
    const todo = [id];
    while (todo.length) {
      const cur = todo.pop()!;
      for (const e of this.inc.get(cur) ?? []) {
        if (!HIERARCHY_RELS.has(e.p) || e.s === id || seen.includes(e.s)) continue;
        if (!SPACE_CLASSES.has(this.nodes.get(e.s)?.class ?? "")) continue;
        seen.push(e.s);
        todo.push(e.s);
      }
    }
    return seen;
  }

  basisOf(ruleId: string): { id: string; label: string; class?: string; status?: string }[] {
    return (this.out.get(ruleId) ?? [])
      .filter((e) => e.p === "based_on")
      .map((e) => {
        const t = this.nodes.get(e.o);
        return { id: e.o, label: this.label(e.o), ...(t ? { class: t.class } : {}), ...(t?.source.status ? { status: t.source.status } : {}) };
      });
  }

  ruleEntry(rid: string, via: string[] = [], scope: RuleEntry["scope"] = "self"): RuleEntry {
    const r = this.nodes.get(rid)!;
    const p = r.props;
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
    return {
      id: rid,
      label: r.label,
      ...(r.label_en ? { label_en: r.label_en } : {}),
      ...(typeof p.statement === "string" ? { statement: p.statement } : {}),
      params: p.params && typeof p.params === "object" && !Array.isArray(p.params) ? (p.params as Record<string, unknown>) : {},
      ...(typeof p.severity === "string" ? { severity: p.severity } : {}),
      check: typeof p.check === "string" ? p.check : null,
      bulc_tools: list(p.bulc_tools),
      bulc_rules: list(p.bulc_rules),
      via,
      scope,
      basis: this.basisOf(rid),
      ...(r.source.status ? { status: r.source.status } : {}),
      packs: r.packs,
      user_packs: this.userPacks(r.packs),
    };
  }

  /** The non-built-in packs among the given pack ids. */
  userPacks(packs: string[]): string[] {
    return packs.filter((p) => this.pack(p)?.raw.builtin === false);
  }

  rulesFor(keys: string[]): RulesFor {
    if (!keys.length) throw new OntologyError("give a space type or installation condition id (SPACE:… / COND:…) / 공간 유형이나 설치 조건 id 가 필요합니다");
    const targets = keys.map((k) => this.resolve(k, [...SPACE_CLASSES]));
    const scope = new Map<string, "self" | "parent" | "child">();
    const up: string[] = [];
    const down: string[] = [];
    for (const t of targets) scope.set(t, "self");
    for (const t of targets) {
      for (const u of this.up(t).slice(1))
        if (!scope.has(u)) {
          scope.set(u, "parent");
          up.push(u);
        }
    }
    for (const t of targets) {
      if (this.nodes.get(t)!.class !== "SpaceType") continue;
      for (const d of this.down(t))
        if (!scope.has(d)) {
          scope.set(d, "child");
          down.push(d);
        }
    }
    const rank = { self: 0, parent: 1, child: 2 };
    const found = new Map<string, { via: string[]; scope: "self" | "parent" | "child" }>();
    for (const [sc, kind] of scope) {
      for (const e of this.inc.get(sc) ?? []) {
        if (e.p !== "applies_to" || this.nodes.get(e.s)?.class !== "DesignRule") continue;
        const f = found.get(e.s) ?? { via: [], scope: kind };
        if (!f.via.includes(sc)) f.via.push(sc);
        if (rank[kind] < rank[f.scope]) f.scope = kind;
        found.set(e.s, f);
      }
    }
    const rules = [...found].map(([rid, f]) => this.ruleEntry(rid, f.via, f.scope));
    rules.sort((x, y) => (SEVERITY_RANK[x.severity ?? ""] ?? 3) - (SEVERITY_RANK[y.severity ?? ""] ?? 3) || rank[x.scope] - rank[y.scope] || cmp(x.id, y.id));
    return {
      targets: targets.map((t) => ({ id: t, label: this.label(t), class: this.nodes.get(t)!.class })),
      scope_up: up,
      scope_down: down,
      rules,
    };
  }

  // ── stats ───────────────────────────────────────────────────────────
  stats(packId?: string) {
    const ids = packId ? (this.pack(packId)?.nodeIds ?? []) : [...this.nodes.keys()];
    const edges = packId ? (this.pack(packId)?.edges ?? []) : this.edges;
    const count = (vals: string[]) => {
      const m: Record<string, number> = {};
      for (const v of vals) m[v] = (m[v] ?? 0) + 1;
      return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1] || cmp(a[0], b[0])));
    };
    const nodes = ids.map((i) => this.nodes.get(i)!).filter(Boolean);
    return {
      nodes: nodes.length,
      edges: edges.length,
      dangling_edges: edges.filter((e) => e.dangling).length,
      classes: count(nodes.map((n) => n.class)),
      relations: count(edges.map((e) => e.p)),
      source_status: count(nodes.map((n) => n.source.status ?? "(none)")),
      groups: count(nodes.map((n) => this.vocab.classes[n.class]?.group ?? "?")),
    };
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Binary heap of (cost, id), ordered like Python's heapq on tuples. */
class MinHeap {
  private a: [number, string][] = [];
  get size(): number {
    return this.a.length;
  }
  private less(i: number, j: number): boolean {
    const x = this.a[i];
    const y = this.a[j];
    return x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]);
  }
  push(cost: number, id: string): void {
    const a = this.a;
    a.push([cost, id]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(i, p)) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }
  pop(): [number, string] | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && this.less(l, m)) m = l;
        if (r < a.length && this.less(r, m)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}
