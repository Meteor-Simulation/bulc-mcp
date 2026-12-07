// Validation of pack vocabularies and node definitions (shared by the loader, the store and the writer).
import { asText, clipLine, oneLine, quoted } from "./text.js";
import {
  CHECK_PARAMS,
  ID_RE,
  MACHINE_CHECKS,
  MANUAL_CHECKS,
  SEVERITIES,
  type Issue,
  type NodeDef,
  type RawPack,
  type Vocabulary,
} from "./types.js";

/**
 * Issues listed per pack (all of them are counted). A pack full of broken entries must not fill the memory with millions
 * of findings: the first few hundred tell what is wrong, the counts by code tell how much. Engineering safeguard.
 */
export const MAX_ISSUES = 500;

/** Issue counts of a pack: all findings, also those not listed. */
export interface IssueCounts {
  errors: number;
  warnings: number;
  /** Findings by code. */
  codes: Record<string, number>;
  /** Findings counted but not listed (beyond MAX_ISSUES). */
  unlisted: number;
}

/** An issue as printed: message, id and file on one line (pack text inside them is data). */
export function cleanIssue(i: Issue): Issue {
  return {
    ...i,
    message: clipLine(i.message, 1000),
    ...(i.id !== undefined ? { id: oneLine(i.id) } : {}),
    ...(i.file !== undefined ? { file: clipLine(i.file, 200) } : {}),
    ...(i.pack !== undefined ? { pack: clipLine(i.pack, 80) } : {}),
  };
}

/**
 * A capped issue list: every issue is counted, the first MAX_ISSUES are kept, and so is any issue `keep` asks for (the
 * issues of the nodes and files an edit touches, so a write is never let through because its error was not listed).
 */
export class IssueList {
  readonly items: Issue[] = [];
  readonly counts: IssueCounts = { errors: 0, warnings: 0, codes: Object.create(null) as Record<string, number>, unlisted: 0 };

  constructor(
    private readonly keep?: (i: Issue) => boolean,
    private readonly cap = MAX_ISSUES,
  ) {}

  push(...list: Issue[]): void {
    for (const i of list) this.add(i);
  }

  add(raw: Issue): void {
    const i = cleanIssue(raw);
    if (i.level === "error") this.counts.errors++;
    else this.counts.warnings++;
    this.counts.codes[i.code] = (this.counts.codes[i.code] ?? 0) + 1;
    if (this.items.length < this.cap || this.keep?.(i)) this.items.push(i);
    else this.counts.unlisted++;
  }

  /** Add counts of issues that were counted elsewhere but not listed. */
  addUnlisted(c: IssueCounts | undefined): void {
    if (!c) return;
    this.counts.errors += c.errors;
    this.counts.warnings += c.warnings;
    this.counts.unlisted += c.unlisted;
    for (const [k, n] of Object.entries(c.codes)) this.counts.codes[k] = (this.counts.codes[k] ?? 0) + n;
  }
}

export interface Refs {
  /** Tool names a rule may list in props.bulc_tools (null: do not check). */
  tools: Set<string> | null;
  /** BULC knowledge rule ids a rule may list in props.bulc_rules (null: do not check). */
  rules: Set<string> | null;
}

/** A map without a prototype, so names such as `constructor` or `toString` are never found by accident. */
const bare = <T>(from: Record<string, T> = {}): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, from);

/** Own-key lookup that is safe for any name (`constructor`, `__proto__`, …). */
export const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

export function emptyVocabulary(): Vocabulary {
  return { classes: bare(), relations: bare(), sourceStatus: bare(), checkKinds: new Set([...MACHINE_CHECKS, ...MANUAL_CHECKS]), prefixClass: new Map() };
}

export function cloneVocabulary(v: Vocabulary): Vocabulary {
  return {
    classes: bare(v.classes),
    relations: bare(v.relations),
    sourceStatus: bare(v.sourceStatus),
    checkKinds: new Set(v.checkKinds),
    prefixClass: new Map(v.prefixClass),
  };
}

/** Add a pack's classes, relations, statuses and check kinds to the cumulative vocabulary. */
export function mergeVocabulary(v: Vocabulary, pack: RawPack, issues: Issue[]): void {
  const at = { pack: pack.id, file: pack.metaFile ?? undefined };
  for (const [name, c] of Object.entries(pack.classes)) {
    const prev = v.classes[name];
    if (prev) {
      if (prev.prefix !== c.prefix)
        issues.push({ ...at, level: "error", code: "vocab", message: `class ${name} has prefix ${c.prefix} here but ${prev.prefix} in an earlier pack — use the same prefix / 클래스 접두어 충돌` });
      else v.classes[name] = { ...c, ...prev, label_en: prev.label_en ?? c.label_en, group: prev.group ?? c.group };
      continue;
    }
    const owner = v.prefixClass.get(c.prefix);
    if (owner) {
      issues.push({ ...at, level: "error", code: "vocab", message: `class ${name}: prefix ${c.prefix} already belongs to class ${owner} — choose another prefix / 접두어 중복` });
      continue;
    }
    v.classes[name] = { ...c };
    v.prefixClass.set(c.prefix, name);
  }
  for (const [name, r] of Object.entries(pack.relations)) {
    const prev = v.relations[name];
    if (prev) {
      if (prev.inverse && r.inverse && prev.inverse !== r.inverse)
        issues.push({
          ...at,
          level: "warning",
          code: "vocab",
          message: `relation ${name}: inverse ${quoted(r.inverse)} differs from ${quoted(prev.inverse)} of an earlier pack — the earlier one is kept / 역관계 불일치`,
        });
      continue;
    }
    v.relations[name] = { ...r };
  }
  for (const [k, text] of Object.entries(pack.sourceStatus)) if (!(k in v.sourceStatus)) v.sourceStatus[k] = text;
  for (const k of pack.checkKinds) v.checkKinds.add(k);
}

export interface NodeContext {
  pack: string;
  file?: string;
  line?: number;
  /** Class of the node in an earlier pack when this definition is an overlay. */
  baseClass?: string;
}

/** A list of names (bulc_tools, bulc_rules): text entries of a list, or one text; anything else is left out. */
export const listOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number").map((x) => String(x)) : typeof v === "string" ? [v] : [];

/**
 * Checks of one node definition that need only the vocabulary (not the other nodes).
 * Overlays (ctx.baseClass set) may omit class, label, summary and source.
 */
export function validateNodeDef(node: NodeDef, v: Vocabulary, ctx: NodeContext, refs: Refs): Issue[] {
  const out: Issue[] = [];
  const at = { pack: ctx.pack, file: ctx.file, line: ctx.line, id: node.id };
  const err = (code: string, message: string) => out.push({ ...at, level: "error", code, message });
  const warn = (code: string, message: string) => out.push({ ...at, level: "warning", code, message });
  const overlay = ctx.baseClass !== undefined;
  const m = ID_RE.exec(node.id) ? node.id.split(":")[0] : null;
  if (!m) err("bad_id", `id ${quoted(node.id)} must be <PREFIX>:<Name> in ASCII, e.g. RULE:COV-2P1 / id 형식 오류`);
  const cls = node.class ?? ctx.baseClass;
  if (!cls)
    err(
      "unknown_class",
      `class is missing${m && !v.prefixClass.has(m) ? ` and prefix ${m} belongs to no known class` : ""} — give one of: ${Object.entries(v.classes)
        .map(([n, c]) => `${n} (${c.prefix})`)
        .join(", ")} / class 가 없습니다`,
    );
  else if (overlay && node.class && node.class !== ctx.baseClass)
    err("overlay_class", `class ${quoted(node.class)} differs from ${ctx.baseClass} of the node it overlays — an overlay keeps the class / 덮어쓰기는 클래스를 바꿀 수 없습니다`);
  else if (!has(v.classes, cls)) err("unknown_class", `unknown class ${quoted(cls)} — known: ${Object.keys(v.classes).join(", ")} / 알 수 없는 클래스`);
  else if (m && v.classes[cls].prefix !== m) err("prefix_mismatch", `prefix ${m} does not match class ${cls} (${v.classes[cls].prefix}:…) / 접두어가 클래스와 다릅니다`);
  if (!overlay && !node.label) err("missing_label", "label is missing — give a Korean noun phrase / label 이 없습니다");
  if (!overlay && !node.summary) warn("missing_summary", "no summary — add 1–3 sentences / summary 가 없습니다");
  if (node.source) {
    const st = node.source.status;
    if (typeof st !== "string" || !has(v.sourceStatus, st))
      err("bad_status", `source.status ${quoted(st ?? "")} is not one of ${Object.keys(v.sourceStatus).join(", ")} / 출처 상태 오류`);
  } else if (!overlay) warn("missing_source", "no source {title, ref, status} / source 가 없습니다");
  for (const r of node.rel ?? []) {
    if (!has(v.relations, r.type)) err("unknown_relation", `unknown relation ${quoted(r.type)} → ${quoted(r.target)} — known: ${Object.keys(v.relations).join(", ")} / 알 수 없는 관계`);
    if (!ID_RE.test(r.target)) err("bad_target", `relation ${quoted(r.type)} → ${quoted(r.target)}: the target must be a node id <PREFIX>:<Name> / 대상 id 형식 오류`);
    else if (r.target === node.id) warn("self_loop", `relation ${quoted(r.type)} points to the node itself — ignored / 자기 자신을 가리키는 관계`);
  }
  if (cls === "DesignRule") {
    const p = node.props ?? {};
    if (!overlay || "statement" in p) {
      if (typeof p.statement !== "string" || !p.statement.trim()) err("rule_statement", "DesignRule needs props.statement (one sentence) / 설계 규칙에는 props.statement 가 필요합니다");
    }
    if (!overlay || "severity" in p) {
      if (!SEVERITIES.includes(p.severity as (typeof SEVERITIES)[number])) err("rule_severity", `DesignRule props.severity must be error, warning or info (got ${quoted(p.severity ?? "")}) / severity 오류`);
    }
    if (p.check !== undefined && p.check !== null && (typeof p.check !== "string" || !v.checkKinds.has(p.check)))
      err(
        "rule_check",
        `${typeof p.check === "string" ? `unknown check kind ${quoted(p.check)}` : `check must be the name of a check kind, not ${kindOf(p.check)}`} — use one of ${[...v.checkKinds].join(", ")} or null / 알 수 없는 검사 종류`,
      );
    if (p.params !== undefined && p.params !== null && (typeof p.params !== "object" || Array.isArray(p.params)))
      err("rule_params", "props.params must be a mapping / params 는 매핑이어야 합니다");
    for (const key of ["bulc_tools", "bulc_rules"] as const) {
      const val = p[key];
      if (val !== undefined && val !== null && typeof val !== "string" && !(Array.isArray(val) && val.every((x) => typeof x === "string")))
        warn("bad_type", `props.${key} must be a list of names — other entries are ignored / ${key} 는 이름 목록이어야 합니다`);
    }
    if (refs.tools) for (const t of listOf(p.bulc_tools)) if (!refs.tools.has(t)) warn("unknown_tool", `bulc_tools: ${quoted(t)} is not a known BULC tool / 알 수 없는 BULC 도구`);
    if (refs.rules) for (const r of listOf(p.bulc_rules)) if (!refs.rules.has(r)) warn("unknown_bulc_rule", `bulc_rules: ${quoted(r)} is not a rule of the BULC knowledge pack / 알 수 없는 BULC 규칙`);
  }
  return out;
}

/** "a list", "an object", "a number" … for messages that must not quote the value. */
export const kindOf = (v: unknown): string => (Array.isArray(v) ? "a list" : v === null ? "null" : typeof v === "object" ? "an object" : `a ${typeof v}`);

/** Any value as one short line (for messages). */
export const shortText = (v: unknown, n = 60): string => clipLine(asText(v), n);

/** Machine checks need their params; warn when a (merged) rule lacks them. */
export function checkRuleParams(id: string, props: Record<string, unknown>, at: { pack: string; file?: string }): Issue | null {
  const kind = props.check;
  if (typeof kind !== "string" || !has(CHECK_PARAMS, kind)) return null;
  const params = (props.params && typeof props.params === "object" ? props.params : {}) as Record<string, unknown>;
  const missing = CHECK_PARAMS[kind].filter((k) => !Object.prototype.hasOwnProperty.call(params, k) || params[k] === undefined || params[k] === null);
  if (!missing.length) return null;
  return {
    ...at,
    id,
    level: "warning",
    code: "rule_params",
    message: `check ${kind} reads params.${missing.join(", params.")} — missing, the layout check will answer REVIEW / 검사에 필요한 params 누락`,
  };
}
