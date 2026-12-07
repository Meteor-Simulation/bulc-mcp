// `import-pack <dir|file> [--id x] [--overwrite]` — a thin wrapper over the ontology store (same as bulc_onto_import).
import fs from "node:fs";
import path from "node:path";

export interface ImportOutcome {
  ok: boolean;
  source: string;
  result?: {
    id: string;
    path: string;
    files: string[];
    nodes: number;
    replaced: boolean;
    warnings: { code: string; message: string; id?: string }[];
    warning_counts?: Record<string, number>;
  };
  error?: string;
}

export async function importPack(src: string, o: { id?: string; overwrite?: boolean }): Promise<ImportOutcome> {
  const source = path.resolve(src);
  if (!fs.existsSync(source))
    return { ok: false, source, error: `가져올 폴더나 파일이 없습니다 / not found: ${source}. 경로를 확인하세요. / Check the path.` };
  let store: { importPack(p: string, opts: { id?: string; overwrite?: boolean }): unknown };
  try {
    const mod = await import("../ontology/store.js");
    store = mod.OntologyStore.open();
  } catch (err) {
    return {
      ok: false,
      source,
      error:
        `이 버전의 bulc-mcp에는 온톨로지 저장소가 없습니다(${(err as Error).message}). bulc-mcp를 새 버전으로 설치하세요. / ` +
        "This bulc-mcp build has no ontology store; install a newer bulc-mcp.",
    };
  }
  try {
    const r = (await store.importPack(source, { id: o.id, overwrite: o.overwrite })) as ImportOutcome["result"];
    return { ok: true, source, result: r };
  } catch (err) {
    return { ok: false, source, error: (err as Error).message };
  }
}

export function formatImport(r: ImportOutcome): string {
  if (!r.ok) {
    const hint = /already|이미 있는/i.test(r.error ?? "")
      ? "\n  같은 id의 팩이 이미 있으면 --overwrite로 바꾸거나 --id로 다른 id를 주세요. / If a pack with that id exists, add --overwrite or give another --id."
      : "";
    return `[!!] 온톨로지 팩을 가져오지 못했습니다 / could not import the ontology pack: ${r.source}\n  ${r.error}${hint}`;
  }
  const x = r.result!;
  const lines = [
    `[OK] 온톨로지 팩 '${x.id}'을 ${x.replaced ? "바꿨습니다 / replaced" : "가져왔습니다 / imported"}: ${x.nodes} nodes, ${x.files.length} files`,
    `     ${x.path}`,
  ];
  const total = x.warning_counts ? Object.values(x.warning_counts).reduce((a, b) => a + b, 0) : x.warnings.length;
  for (const w of x.warnings.slice(0, 20)) lines.push(`     경고 / warning [${w.code}]${w.id ? ` ${w.id}` : ""}: ${w.message}`);
  if (total > Math.min(20, x.warnings.length)) lines.push(`     … 경고 모두 / warnings in total: ${total}`);
  lines.push("     AI 앱이 다음 요청부터 이 팩을 씁니다(다시 시작할 필요 없음). / AI apps pick the pack up on the next request; no restart needed.");
  return lines.join("\n");
}
