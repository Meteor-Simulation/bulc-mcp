// `doctor`: Node version, self-test of this server over stdio, BULC app reachability, per-client registration state,
// ontology packs.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BridgeClient } from "../bridge.js";
import { loadConfig } from "../config.js";
import { WEB_NOTES } from "./clients.js";
import { clientStatus, type ClientStatus } from "./engine.js";
import type { LaunchSpec } from "./launch.js";
import type { SetupRoots } from "./roots.js";

export interface SelfTest {
  ok: boolean;
  ms: number;
  serverVersion?: string;
  tools?: number;
  localTools?: number;
  ontologyTools?: number;
  connectionStatus?: string;
  ontologyPacks?: string;
  error?: string;
}

const textOf = (r: unknown): string => {
  const content = (r as { content?: { type: string; text?: string }[] })?.content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
};

/** Start the server (this very file) over stdio, run initialize + tools/list and two local tools. */
export async function selfTest(serverJs: string, timeoutMs = 60_000): Promise<SelfTest> {
  const t0 = Date.now();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
  env.BULC_MCP_WATCH_MS = "0";
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverJs], env, stderr: "pipe" });
  const client = new Client({ name: "bulc-mcp-doctor", version: "1.0.0" });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString("utf8")).slice(-2000);
  });
  try {
    const run = async (): Promise<SelfTest> => {
      await client.connect(transport);
      const info = client.getServerVersion();
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      const status = await client.callTool({ name: "bulc_connection_status", arguments: {} });
      let packs: string | undefined;
      if (names.includes("bulc_onto_packs")) {
        const r = await client.callTool({ name: "bulc_onto_packs", arguments: {} });
        packs = textOf(r).split(/\r?\n/).filter(Boolean).slice(0, 12).join("\n");
      }
      return {
        ok: true,
        ms: Date.now() - t0,
        serverVersion: info?.version,
        tools: tools.length,
        localTools: names.filter((n) => n.startsWith("bulc_")).length,
        ontologyTools: names.filter((n) => n.startsWith("bulc_onto_")).length,
        connectionStatus: textOf(status).split(/\r?\n/)[0],
        ontologyPacks: packs,
      };
    };
    return await Promise.race([run(), timeout]);
  } catch (err) {
    const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" | ");
    return { ok: false, ms: Date.now() - t0, error: `${(err as Error).message}${tail ? ` — server stderr: ${tail}` : ""}` };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}

export interface DoctorReport {
  command: "doctor";
  version: string;
  node: { version: string; ok: boolean };
  launch: LaunchSpec;
  sandboxed: boolean;
  selfTest: SelfTest;
  app: { state: string; url: string; source?: string; appVersion?: string; toolCount?: number };
  clients: ClientStatus[];
  web: { id: string; label: string; note: string }[];
}

export async function runDoctor(o: { version: string; launch: LaunchSpec; roots: SetupRoots; name: string; serverJs: string }): Promise<DoctorReport> {
  const major = Number(process.versions.node.split(".")[0]);
  const probe = await new BridgeClient(loadConfig()).probe();
  return {
    command: "doctor",
    version: o.version,
    node: { version: process.version, ok: major >= 20 },
    launch: o.launch,
    sandboxed: o.roots.sandboxed,
    selfTest: await selfTest(o.serverJs),
    app: {
      state: probe.state,
      url: probe.url,
      source: probe.source,
      appVersion: probe.health?.appVersion,
      toolCount: probe.health?.toolCount,
    },
    clients: clientStatus({ roots: o.roots, launch: o.launch, name: o.name }),
    web: WEB_NOTES.map((w) => ({ id: w.id, label: w.label, note: `${w.note.ko} / ${w.note.en}` })),
  };
}

const STATE_TEXT: Record<string, string> = {
  "this-server": "이 서버로 등록됨 / registered (this server)",
  "other-bulc-mcp": "다른 위치의 bulc-mcp로 등록됨 / registered (another bulc-mcp copy)",
  foreign: "같은 이름의 다른 서버 / another server with this name",
  absent: "등록 안 됨 / not registered",
  unreadable: "파일을 읽을 수 없음 / file unreadable",
};

const APP_TEXT: Record<string, string> = {
  connected: "실행 중 / running",
  not_running: "실행 중이 아님 — BULC 앱을 실행하세요 / not running — start the BULC app",
  not_bulc: "BULC가 아닌 프로그램이 응답 / a non-BULC program answers",
  remote_blocked: "루프백이 아닌 주소라 연결하지 않음 / not a loopback address — not connecting",
};

export function formatDoctor(d: DoctorReport): string {
  const L: string[] = [];
  L.push(`BULC MCP ${d.version} — 연결 점검 / check-up${d.sandboxed ? "  [sandbox: BULC_MCP_SETUP_HOME]" : ""}`);
  L.push(`  Node.js ${d.node.version} ${d.node.ok ? "OK" : "— 20 이상이 필요합니다 / Node 20 or newer is required"}`);
  L.push(`  서버 / server: ${d.launch.serverJs ?? d.launch.args.join(" ")}`);
  const s = d.selfTest;
  if (s.ok) {
    L.push(`[OK] 자체 시험 / self-test: initialize + tools/list → ${s.tools} tools (bulc_* ${s.localTools}, ontology ${s.ontologyTools}) in ${s.ms} ms`);
    if (s.connectionStatus) L.push(`     bulc_connection_status: ${s.connectionStatus}`);
  } else {
    L.push(`[!!] 자체 시험 실패 / self-test failed: ${s.error}`);
    L.push("     서버를 다시 설치하거나(설치 파일 다시 실행) 'npm run build' 후 다시 시도하세요. / Reinstall (run the installer again) or rebuild, then retry.");
  }
  const a = d.app;
  L.push(`[${a.state === "connected" ? "OK" : "--"}] BULC 앱 / BULC app: ${APP_TEXT[a.state] ?? a.state} (${a.url}${a.appVersion ? `, BULC ${a.appVersion}` : ""}${a.toolCount !== undefined ? `, ${a.toolCount} tools` : ""})`);
  if (s.ontologyPacks) {
    L.push("     온톨로지 팩 / ontology packs:");
    for (const line of s.ontologyPacks.split("\n")) L.push(`       ${line}`);
  }
  L.push("  AI 앱 / AI apps:");
  for (const c of d.clients) {
    const reg = c.files.filter((f) => f.state !== "absent");
    const head = `${c.label}${c.detected ? "" : " (설치되지 않음 / not installed)"}`;
    if (!reg.length) L.push(`   [--] ${head}: ${STATE_TEXT.absent}`);
    for (const f of reg)
      L.push(`   [${f.state === "this-server" ? "OK" : f.state === "unreadable" ? "!!" : "--"}] ${head}: ${STATE_TEXT[f.state]}${f.profile ? ` · profile ${f.profile}` : ""} — ${f.file}${f.detail ? ` (${f.detail})` : ""}`);
  }
  for (const w of d.web) L.push(`   [--] ${w.label}: ${w.note}`);
  return L.join("\n");
}
