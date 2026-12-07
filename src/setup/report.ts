// The small self-contained HTML result page of `setup --report` (the installer opens it on its finish page).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { clientById, WEB_NOTES } from "./clients.js";
import type { ClientResult, Outcome } from "./engine.js";
import { writeAtomic } from "./fsutil.js";

export interface ReportData {
  version: string;
  dryRun: boolean;
  launch: string;
  /** The entry name (--name, default "bulc"): repeated in the fix command for name conflicts. */
  name: string;
  results: ClientResult[];
  /** The quick guide, when installed next to the package (installer layout). */
  guide: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const OK: Outcome[] = ["registered", "updated", "unchanged"];

const STATE: Record<Outcome, { ko: string; en: string; cls: string }> = {
  registered: { ko: "연결함", en: "Connected", cls: "ok" },
  updated: { ko: "연결 정보 고침", en: "Updated", cls: "ok" },
  unchanged: { ko: "이미 연결됨", en: "Already connected", cls: "ok" },
  "not-found": { ko: "설치되지 않음", en: "Not installed", cls: "skip" },
  conflict: { ko: "건너뜀(이름 충돌)", en: "Skipped (name in use)", cls: "warn" },
  failed: { ko: "실패", en: "Failed", cls: "bad" },
  removed: { ko: "연결 해제", en: "Removed", cls: "ok" },
  "not-registered": { ko: "연결 안 됨", en: "Not connected", cls: "skip" },
  kept: { ko: "남겨 둠", en: "Kept", cls: "warn" },
};

/** Where the installer puts the quick guide: <install dir>/guide/index.html, next to <install dir>/app. */
export function findGuide(pkgRoot: string): string | null {
  const p = path.resolve(pkgRoot, "..", "guide", "index.html");
  return fs.existsSync(p) ? p : null;
}

function rows(results: ClientResult[], lang: "ko" | "en"): string {
  return results
    .map((r) => {
      const st = STATE[r.outcome];
      const def = clientById(r.id);
      const files = r.files
        .filter((f) => f.action !== "absent")
        .map((f) => `<code>${esc(f.file)}</code>${f.via === "cli" ? " <span class=\"muted\">(claude CLI)</span>" : ""}`)
        .join("<br>");
      const detail = r.outcome === "failed" || r.outcome === "conflict" ? `<div class="detail">${esc(r.message)}</div>` : "";
      const next = OK.includes(r.outcome) ? esc(def.next[lang]) : r.outcome === "not-found" ? "—" : "";
      return (
        `<tr><td><strong>${esc(r.label)}</strong><div class="muted">${esc(def.covers[lang])}</div></td>` +
        `<td><span class="tag ${st.cls}">${esc(st[lang])}</span>${detail}</td>` +
        `<td>${files || "—"}</td><td>${next}</td></tr>`
      );
    })
    .join("\n");
}

export function renderReport(d: ReportData): string {
  const ok = d.results.filter((r) => OK.includes(r.outcome));
  const bad = d.results.filter((r) => r.outcome === "failed" || r.outcome === "conflict");
  const guideLink = d.guide ? pathToFileURL(d.guide).href : null;
  const preview = d.dryRun
    ? `<p class="box warn">미리 보기입니다 — 아무 파일도 바꾸지 않았습니다. / This is a preview (dry run) — no file was changed.</p>`
    : "";
  const summaryKo = ok.length
    ? `AI 앱 ${ok.length}개에 BULC MCP를 연결했습니다${bad.length ? ` (${bad.length}개는 연결하지 못했습니다 — 아래 표를 보세요)` : ""}.`
    : "연결된 AI 앱이 없습니다. 아래 표와 '도움말'을 보세요.";
  const summaryEn = ok.length
    ? `BULC MCP is connected to ${ok.length} AI app${ok.length > 1 ? "s" : ""}${bad.length ? ` (${bad.length} could not be connected — see the table)` : ""}.`
    : "No AI app is connected. See the table and the help below.";
  const web = (lang: "ko" | "en") => WEB_NOTES.map((w) => `<li><strong>${esc(w.label)}</strong> — ${esc(w.note[lang])}</li>`).join("");
  // a different MCP server already uses the name: give the exact command line (installer users have no bulc-mcp command on PATH)
  const named = d.results.filter((r) => r.files.some((f) => f.action === "conflict" && f.ownership === "foreign")).map((r) => r.id);
  const base = `${d.launch} setup --clients ${named.join(",")}`;
  const forceCmd = `${base}${d.name === "bulc" ? "" : ` --name ${d.name}`} --force`;
  const altName = d.name === "bulc-mcp" ? "bulc-mcp-2" : "bulc-mcp";
  const nameCmd = `${base} --name ${altName}`;
  const nameHelp = named.length
    ? {
        ko:
          `<li><strong>이름이 겹쳐 건너뛴 앱이 있습니다.</strong> 그 앱의 설정 파일에 <code>${esc(d.name)}</code>라는 이름으로 다른 MCP 서버가 이미 있습니다(표의 '결과' 칸에 그 명령이 보입니다). ` +
          `예전에 쓰던 연결처럼 더 이상 필요 없는 항목이면, 명령 프롬프트(cmd)에 아래 명령을 붙여 넣어 덮어쓰세요(원래 파일은 백업됩니다):<br><code>${esc(forceCmd)}</code><br>` +
          `그 항목을 계속 써야 하면 다른 이름으로 함께 등록하세요:<br><code>${esc(nameCmd)}</code></li>`,
        en:
          `<li><strong>Some apps were skipped because the name is taken.</strong> Their configuration already has another MCP server called <code>${esc(d.name)}</code> (its command is shown in the table). ` +
          `If it is no longer needed — an old connection, for example — paste this into a Command Prompt (cmd) to replace it (the file is backed up first):<br><code>${esc(forceCmd)}</code><br>` +
          `To keep it, register BULC MCP under another name next to it:<br><code>${esc(nameCmd)}</code></li>`,
      }
    : { ko: "", en: "" };
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>불씨 BUL:C MCP 연결 결과 / BULC MCP connection result</title>
<style>
  :root { color-scheme: light dark; --fg:#1d2330; --muted:#5d6675; --bg:#fff; --line:#d9dee7; --ok:#1d7a3e; --warn:#9a6a00; --bad:#b3261e; --box:#f4f6fa; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6e9ef; --muted:#a3abb8; --bg:#16191f; --line:#343a46; --ok:#5fcf86; --warn:#f0c05a; --bad:#ff8a80; --box:#1f242c; } }
  body { font-family: "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0; line-height: 1.6; word-break: keep-all; }
  main { max-width: 1040px; margin: 0 auto; padding: 28px 20px 60px; }
  h1 { font-size: 1.6rem; margin: 0 0 4px; } h2 { font-size: 1.2rem; margin: 32px 0 8px; border-bottom: 1px solid var(--line); padding-bottom: 4px; }
  .muted { color: var(--muted); font-size: .9em; } code { font-family: Consolas, "D2Coding", monospace; font-size: .85em; overflow-wrap: anywhere; }
  table { border-collapse: collapse; width: 100%; } th, td { border-bottom: 1px solid var(--line); padding: 8px 6px; text-align: left; vertical-align: top; }
  th { font-size: .85em; color: var(--muted); font-weight: 600; }
  .tag { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: .85em; font-weight: 600; border: 1px solid currentColor; white-space: nowrap; }
  .tag.ok { color: var(--ok); } .tag.warn { color: var(--warn); } .tag.bad { color: var(--bad); } .tag.skip { color: var(--muted); }
  .detail { font-size: .85em; color: var(--bad); margin-top: 4px; }
  .box { background: var(--box); border-left: 4px solid var(--ok); padding: 10px 14px; border-radius: 4px; }
  .box.warn { border-left-color: var(--warn); } .box.bad { border-left-color: var(--bad); }
  a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>불씨 BUL:C MCP 연결 결과</h1>
<p class="muted">BULC MCP ${esc(d.version)} · 실행 명령 / launch: <code>${esc(d.launch)}</code></p>
${preview}
<p class="box ${bad.length ? "warn" : ok.length ? "" : "bad"}">${esc(summaryKo)}</p>

<h2>이제 할 일</h2>
<ol>
  <li><strong>BULC 데스크톱 앱을 실행해 두세요.</strong> AI는 실행 중인 BULC 앱을 통해 작업합니다. 앱이 꺼져 있어도 규칙·지식 검색과 온톨로지 도구는 동작합니다.</li>
  <li><strong>연결한 AI 앱을 완전히 종료한 뒤 다시 실행하세요.</strong> 앱은 시작할 때 설정을 읽습니다. 앱마다 확인하는 곳은 아래 표의 '확인 방법'에 있습니다.</li>
  <li>AI에게 <q>BULC 연결 상태를 확인해 줘</q>라고 말해 보세요.${guideLink ? ` 예시 요청 10가지는 <a href="${esc(guideLink)}">사용 안내</a>에 있습니다.` : ""}</li>
</ol>

<h2>AI 앱별 결과</h2>
<table>
<thead><tr><th>AI 앱</th><th>결과</th><th>설정 파일</th><th>확인 방법</th></tr></thead>
<tbody>
${rows(d.results, "ko")}
</tbody>
</table>

<h2>웹에서 쓰는 ChatGPT·Gemini</h2>
<ul>${web("ko")}</ul>

<h2>도움말</h2>
<ul>
  <li>설정 파일을 바꾸기 전에 원래 파일을 <code>파일이름.bulc-mcp-backup</code>으로 남겨 두었습니다.</li>
  <li>설치되지 않은 앱은 건드리지 않았습니다. 나중에 앱을 설치했다면 ${d.guide ? "시작 메뉴 › BULC MCP › <strong>AI 앱 다시 연결</strong>" : "<code>bulc-mcp setup</code>"}을 실행하세요.</li>
  <li>연결이 보이지 않으면 ${d.guide ? "시작 메뉴 › BULC MCP › <strong>연결 점검</strong>" : "<code>bulc-mcp doctor</code>"}을 실행해 결과를 확인하세요.</li>
  ${nameHelp.ko}
</ul>

<h2 lang="en">In English</h2>
<div lang="en">
<p class="box ${bad.length ? "warn" : ok.length ? "" : "bad"}">${esc(summaryEn)}</p>
<ol>
  <li><strong>Keep the BULC desktop app running.</strong> The AI works through the running app; knowledge, rule and ontology tools work without it.</li>
  <li><strong>Quit each connected AI app completely and start it again</strong> — apps read their configuration at start-up. Where to look is listed in the table.</li>
  <li>Ask the AI: <q>Check the BULC connection.</q>${guideLink ? ` Ten example requests are in the <a href="${esc(guideLink)}">quick guide</a>.` : ""}</li>
</ol>
<table>
<thead><tr><th>AI app</th><th>Result</th><th>Config file</th><th>Where to look</th></tr></thead>
<tbody>
${rows(d.results, "en")}
</tbody>
</table>
<h3>ChatGPT and Gemini on the web</h3>
<ul>${web("en")}</ul>
<p class="muted">Every changed file was backed up first as <code>&lt;file&gt;.bulc-mcp-backup</code>. Apps that are not installed were not touched; after installing one, run ${d.guide ? "Start menu › BULC MCP › Reconnect AI apps" : "<code>bulc-mcp setup</code>"}. If something does not show up, run ${d.guide ? "Start menu › BULC MCP › Check connection" : "<code>bulc-mcp doctor</code>"}.</p>
${nameHelp.en ? `<ul>${nameHelp.en}</ul>` : ""}
</div>
</main>
</body>
</html>
`;
}

export function writeReport(file: string, d: ReportData): string {
  const abs = path.resolve(file);
  writeAtomic(abs, renderReport(d));
  return abs;
}
