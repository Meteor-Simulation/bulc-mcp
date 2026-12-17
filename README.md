# BULC MCP

<p align="center">
  <img src="icon.png" alt="BULC" width="160"/>
</p>

<p align="center">
  <strong>BULC 데스크톱 앱을 AI 로 조작하는 MCP 서버 — 화재·연기 해석, 피난, HVAC 제연, 스프링클러·물분무 수리계산</strong><br/>
  <strong>An MCP server that lets AI assistants drive the BULC desktop app — fire &amp; smoke CFD, evacuation, HVAC smoke control, sprinkler &amp; water-spray hydraulics</strong>
</p>

<p align="center">
  <strong>불씨 BUL:C MCP</strong> — ChatGPT · Gemini · Claude 에서 쓰는 BULC 연결 프로그램<br/>
  <a href="https://github.com/Meteor-Simulation/bulc-mcp/releases/latest"><strong>Windows 설치 프로그램 내려받기 · Download the Windows installer</strong></a>
</p>

<p align="center">
  <a href="#한국어">한국어</a> · <a href="#english">English</a>
</p>

---

## 한국어

### 무엇인가

BULC MCP(불씨 BUL:C MCP)는 [Model Context Protocol](https://modelcontextprotocol.io) 서버입니다. ChatGPT 데스크톱 앱, Gemini CLI, Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code 같은 MCP 클라이언트의 AI 가
**이 PC 에서 실행 중인 BULC 데스크톱 앱**(FDS 6.10.1 기반 GPU 화재 시뮬레이터, 2D/3D 건물 편집기)을 자연어로 조작하게 합니다.

- **앱의 모든 기능**: 프로젝트 열기·저장, 도면 인식, 형상·Shape Studio, 격자, 해석 설정·사전 점검·실행·진행 확인, 출력, 화원, 재료, 감지기·제어, 스프링클러/물분무 배관망과 수리계산·펌프 사양·설계 검토, HVAC 덕트망, 피난 배치·실행·결과, 화재 결과 요약·ASET 판정, 결과 뷰어(결과 세트 열기·데이터셋 읽기), 화면 보기(레이어·물체 숨기기·화면 가운데 맞춤·3D 연기 미리보기)·화면 캡처 — BULC 0.108 기준 **앱 도구 298종**(BIM 평면·IFC 가져오기/내보내기, 압력 존·누설·문 상태, FDS 전문가 키, Shape Studio CAD, 온톨로지 조회 포함)을 그대로 노출합니다. 앱을 업데이트하면 새 도구가 이 서버를 다시 설치하지 않아도 따라옵니다.
- **도면 기반 작업**: 사용자가 PC 의 도면 파일(DWG, DXF, PDF, 이미지, ZIP 묶음, IFC) 경로를 알려 주면, 서버가 파일을 **로컬에서** 분류하고(`bulc_drawing_intake`) 맞는 작업 절차를 돌려줍니다. 건축 평면도는 앱이 벽·문·창·기둥·실명을 인식해 건물을 만들고(`arch_analyze_drawing` → `arch_import_building`), 스프링클러·물분무 배관 도면은 배관망을 만듭니다(`spr_analyze_drawing` → `spr_import_network`).
- **오류를 줄이는 지식 팩**: 온톨로지(클래스 83개), 규칙 219개(조건 → 확인 → 고치는 법), 흔한 LLM 실수 38개, 단계별 플레이북 7편, 한·영·FDS·도구 용어집, FDS 6.10.1 키 참조를 MCP resources·prompts·도구로 제공합니다. 실행 전 계획 점검(`bulc_plan_check`)과 덱 점검(`bulc_check_deck`)이 들어 있습니다.

- **설치 한 번으로 AI 앱 연결**: Windows 설치 프로그램(전용 Node.js 포함)이나 `bulc-mcp setup` 명령이 이 PC 의 AI 앱 7종(ChatGPT 데스크톱·Codex, Gemini CLI, Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code)을 찾아 등록합니다. 설정 파일은 바꾸기 전에 백업합니다.
- **스프링클러 온톨로지와 내 온톨로지**: 법규 조항 → 설계 규칙 → 공간 유형, 문헌·구성품·현상을 출처 상태와 함께 이은 지식 그래프(내장 팩)를 조회하고, 헤드 배치를 규칙의 매개변수로 검토하며(`bulc_onto_check_layout`), 자사 제품·기준·설계 사례·BULC 해석 근거를 담은 사용자 팩을 만듭니다(`bulc_onto_*` 14종, 앱 없이 동작).

이 저장소에는 BULC 앱이나 해석 엔진의 소스가 없습니다. 서버는 앱이 `127.0.0.1` 에서 여는 브리지에 요청을 전달하는 얇은 클라이언트입니다.

### 분야별로 할 수 있는 일

| 분야 | 대표 도구 | 흐름 |
|---|---|---|
| 프로젝트 | `project_info`, `project_open`, `project_save`, `project_export_fds`, `project_undo`, `fds_apply_text`, `capture_view` | 연 프로젝트 읽기 → 편집 → 저장(덮어쓰기는 확인 뒤) |
| 건축 도면 → 건물 | `arch_analyze_drawing`, `arch_import_building`, `arch_import_floorplan_report`, `add_wall`·`add_door`·`add_window` | 인식 → 질문 확인 → dryRun → 생성(되돌리기 1단계) |
| 화재·연기 해석 | `set_mesh`·`auto_multimesh`, `add_fire`, `set_all_boundaries_open`, `output_add_tenability_slices`, `sim_preflight`, `sim_start`, `sim_status` | 격자 → 화원(사용자 지시) → 경계 → 출력 → 점검 → 확인 → 실행 |
| 결과·ASET | `results_detect`, `fire_results_summary`, `fire_timeseries`, `fire_compute_aset`, `result_*` | 최대 HRR·감지 시각 → 출구별 ASET(1.8 m) |
| 피난·RSET | `evac_add_agents_batch`, `evac_add_stair`, `evac_add_journey`, `evac_run`, `evac_status`, `evac_get_results` | 배치 → 계단·경로 → 실행 → 출구별 통계·RSET |
| HVAC 제연 | `hvac_add_node`, `hvac_add_duct`, `hvac_add_exhaust_grille`, `hvac_run_calc`, `hvac_apply_to_fds` | 덕트망 → 풍량 계산 → FDS 반영 |
| 스프링클러·물분무 | `spr_analyze_drawing`, `spr_import_network`, `spr_auto_layout`, `spr_run_calc`, `spr_pump_sizing`, `spr_design_review`, `spr_apply_to_fds`, `spr_export_results` | 도면 인식·자동 배치 → 수리계산 → 펌프·검토 → FDS 작동 해석·계산서 |

앱 버전에 따라 도구 집합이 다릅니다. 0.88 이하 앱에는 `project_*`·`sim_*`·`fire_*`·`evac_run`·`arch_*`·`capture_view` 가 없고, 지식 팩의 규칙이 그때의 대안(앱 파일 메뉴, `run_simulation`, 수동 벽 입력)을 알려 줍니다.

### 동작 방식

```
MCP 클라이언트 ──stdio──▶ bulc-mcp (이 저장소)
 (AI 앱)                   ├─ 로컬 도구: 연결 상태 · 지식 검색 · 규칙 · 계획 점검 · 도면 분류 · 덱 점검 · 격자 조언
                           ├─ 온톨로지 팩 도구: 스프링클러 온톨로지 조회 · 헤드 배치 검토 · 사용자 팩 구축
                           ├─ resources: bulc://knowledge/… · bulc://ontology/… (규칙·플레이북·용어집·FDS 키·온톨로지 팩)
                           ├─ prompts: 작업 절차 10종
                           └─ 앱 도구 ──HTTP 127.0.0.1──▶ BULC 데스크톱 앱 (2D/3D 편집기 · 도면 인식 · 덱 생성 · GPU/CPU 솔버)
```

- 앱이 켜져 있으면 앱의 도구 목록을 그대로 쓰고, 꺼져 있으면 내장 스냅샷(이름·설명·입력 스키마만)으로 목록을 채웁니다. 앱이 나중에 켜지거나 도구 집합이 바뀌면 `tools/list_changed` 알림을 보냅니다.
- 앱이 돌려준 그림(`capture_view`)은 이미지로, 구조화 결과(`sim_preflight`, `fire_compute_aset` 등)는 `structuredContent` 로 전달합니다.
- 앱이 HTTP 200 으로 돌려주는 오류 문구(`Tool input error`, `Unknown tool` 등)는 오류(`isError`)로 표시하고 관련 규칙을 덧붙입니다.
- 브리지 포트에서 BULC 가 아닌 프로그램이 응답하면 알아채고 알려 줍니다. 루프백(127.0.0.1) 밖의 주소에는 연결하지 않습니다.

### 요구 사항

1. **BULC 데스크톱 앱**(라이선스 필요), 실행 중이어야 합니다. 0.90 이상을 권합니다(0.88 은 줄어든 도구 집합으로 동작). 설치 파일: [Meteor-Simulation/bulc-releases](https://github.com/Meteor-Simulation/bulc-releases/releases/latest). 브리지는 기본으로 켜져 있습니다(앱 환경 변수 `BULC_BRIDGE=0` 이면 꺼짐).
2. **Node.js 20 이상** — Windows 설치 프로그램을 쓰면 필요 없습니다(전용 Node.js 를 함께 설치합니다).
3. MCP 클라이언트: ChatGPT 데스크톱 앱(Codex 앱·CLI·IDE 확장 포함), Gemini CLI, Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code 등.
   웹 브라우저의 ChatGPT(chatgpt.com)와 Gemini 웹 앱은 인터넷에 공개된 원격(HTTPS) MCP 서버만 받으므로, 이 PC 에서 BULC 앱과 함께 도는 로컬 서버는 연결할 수 없습니다.

### 설치

#### 1. Windows 설치 프로그램(권장)

1. [Releases](https://github.com/Meteor-Simulation/bulc-mcp/releases/latest) 에서 `BULC-MCP-Setup-<버전>.exe` 를 받아 실행합니다. 관리자 권한이 필요 없고(사용자 계정에 설치), 전용 Node.js 를 함께 설치하므로 따로 준비할 것이 없습니다.
2. "AI 앱 연결" 화면에서 연결할 앱을 고릅니다(기본은 전부). 이 PC 에 설치된 앱만 등록하고, 설정 파일은 바꾸기 전에 `<파일>.bulc-mcp-backup` 으로 백업합니다.
3. 설치가 끝나면 연결 결과 페이지와 사용 안내가 열립니다. 연결한 AI 앱을 **완전히 종료했다가 다시 실행**하고, BULC 앱을 켠 뒤 "BULC 연결 상태를 확인해 줘" 라고 요청합니다.

- 시작 메뉴 › BULC MCP: 사용 안내 · AI 앱 다시 연결 · 연결 점검 · 제거. 제거하면 이 설치본을 가리키는 항목만 AI 앱 설정에서 지우고, 직접 만든 온톨로지 팩은 남깁니다.
- 조용한 설치: `/VERYSILENT`(찾은 앱 모두 연결), `/CLIENTS=chatgpt,gemini-cli`(고른 앱만), `/NOCLIENTS`(연결하지 않음), `/LANG=korean|english`.
- 설치 파일 옆 `packs\<팩 폴더>\*.yaml` 에 온톨로지 팩을 두면 설치할 때 함께 가져옵니다(회사 팩을 함께 배포할 때).
- 설치 파일에는 코드 서명이 없어 Windows 가 "PC 보호" 화면을 보일 수 있습니다. 릴리스의 `.sha256` 값과 PowerShell `Get-FileHash <파일>` 결과가 같은지 확인한 뒤 "추가 정보 › 실행" 을 누르십시오.

#### 2. 명령으로 등록(Node.js 20 이상 — Windows · macOS · Linux)

```bash
npx -y github:Meteor-Simulation/bulc-mcp setup            # 찾은 AI 앱에 등록(바꿀 내용을 보여 주고 확인을 받음)
npx -y github:Meteor-Simulation/bulc-mcp setup --dry-run  # 바꿀 내용만 보기
npx -y github:Meteor-Simulation/bulc-mcp doctor           # 자체 시험 · BULC 앱 · AI 앱별 등록 상태 · 온톨로지 팩
npx -y github:Meteor-Simulation/bulc-mcp uninstall        # 이 서버를 가리키는 항목만 지움
```

옵션: `--clients <id,…>|all`, `--only-detected`, `--profile auto|full|compact`, `--name <이름>`(기본 `bulc`), `--npx`, `--command`, `--server`, `--force`, `--yes`, `--json`, `--report <html>`. 종료 코드는 0 성공 · 1 실패 · 2 일부 성공입니다. 설정 파일이 JSON·TOML 로 읽히지 않으면 건드리지 않고 알려 줍니다. macOS·Linux 경로는 자동 시험(단위 시험)만 거쳤습니다.

| AI 앱 | `--clients` id | 등록하는 곳 | 프로필(auto) | 확인하는 곳 |
|---|---|---|---|---|
| ChatGPT 데스크톱 앱 · Codex 앱·CLI·IDE 확장 | `chatgpt` | `~/.codex/config.toml` 의 `[mcp_servers.bulc]` | compact | 설정 › MCP 서버, Codex CLI `/mcp` |
| Gemini CLI | `gemini-cli` | `~/.gemini/settings.json` 의 `mcpServers.bulc` | compact | `/mcp` (작업 폴더를 신뢰해야 시작됨) |
| Google Antigravity | `antigravity` | `~/.gemini/config/mcp_config.json`(이전 위치 `~/.gemini/antigravity/mcp_config.json`) | compact | 에이전트 패널 … › MCP Servers › Manage MCP Servers |
| Claude Desktop | `claude-desktop` | `claude_desktop_config.json` 의 `mcpServers.bulc` | full | 설정 › 개발자 |
| Claude Code | `claude-code` | `claude mcp add --scope user`(CLI 가 없으면 `~/.claude.json`) | full | `/mcp` |
| Cursor | `cursor` | `~/.cursor/mcp.json` | compact | 설정 › MCP |
| VS Code(Copilot 채팅 Agent 모드) | `vscode` | 사용자 `mcp.json` 의 `servers.bulc` | compact | 명령 팔레트 › MCP: List Servers |

`compact` 프로필은 로컬 도구와 `bulc_find_tools`·`bulc_call` 만 노출합니다(도구 수 상한이 있는 클라이언트용 — 앱 도구는 이름으로 찾아 호출). ChatGPT 데스크톱 앱·Antigravity·Cursor·VS Code 가 등록 항목을 실제로 불러오는지는 각 앱에서 확인하십시오(이 저장소의 시험은 설정 파일까지 확인합니다).

#### 3. 직접 설정

**Claude Desktop** — 설정 파일(Windows `%APPDATA%\Claude\claude_desktop_config.json`, macOS `~/Library/Application Support/Claude/claude_desktop_config.json`)에 추가합니다.

```json
{
  "mcpServers": {
    "bulc": {
      "command": "npx",
      "args": ["-y", "github:Meteor-Simulation/bulc-mcp"]
    }
  }
}
```

Windows 에서 `npx` 를 찾지 못하면 `"command": "cmd", "args": ["/c", "npx", "-y", "github:Meteor-Simulation/bulc-mcp"]` 로 바꿉니다.

**Claude Code**

```bash
claude mcp add bulc --scope user -- npx -y github:Meteor-Simulation/bulc-mcp
```

**Cursor** (`~/.cursor/mcp.json`) — 도구 수 상한이 있는 클라이언트는 `compact` 프로필을 권합니다.

```json
{ "mcpServers": { "bulc": { "command": "npx", "args": ["-y", "github:Meteor-Simulation/bulc-mcp"], "env": { "BULC_MCP_PROFILE": "compact" } } } }
```

**VS Code** (`.vscode/mcp.json`)

```json
{ "servers": { "bulc": { "type": "stdio", "command": "npx", "args": ["-y", "github:Meteor-Simulation/bulc-mcp"] } } }
```

**ChatGPT 데스크톱 앱 · Codex** (`~/.codex/config.toml`) — Windows 에서는 `command = "cmd"`, `args = ["/c", "npx", "-y", "github:Meteor-Simulation/bulc-mcp"]`.

```toml
[mcp_servers.bulc]
command = "npx"
args = ["-y", "github:Meteor-Simulation/bulc-mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 600

[mcp_servers.bulc.env]
BULC_MCP_PROFILE = "compact"
```

**Gemini CLI** (`~/.gemini/settings.json`) · **Google Antigravity** (`~/.gemini/config/mcp_config.json`)

```json
{ "mcpServers": { "bulc": { "command": "npx", "args": ["-y", "github:Meteor-Simulation/bulc-mcp"], "env": { "BULC_MCP_PROFILE": "compact" }, "timeout": 600000 } } }
```

**소스에서**

```bash
git clone https://github.com/Meteor-Simulation/bulc-mcp.git
cd bulc-mcp
npm install        # prepare 단계에서 빌드합니다
node build/server.js
```

클라이언트 설정의 `command` 는 `node`, `args` 는 `["<저장소 경로>/build/server.js"]` 로 둡니다.

### 앱 찾기(브리지 주소와 토큰)

설정 없이 동작합니다. BULC 앱(0.90 이상)은 브리지를 열 때 사용자 설정 폴더에 **발견 파일** `BULC/bridge.json`(Windows `%APPDATA%\BULC\bridge.json`)을 쓰고, 이 서버가 그 파일에서 주소·포트·토큰을 읽습니다. 앱이 8787 이 아닌 포트에서 돌아도(다른 프로그램이 8787 을 쓰는 경우) 그대로 찾습니다. 종료된 앱이 남긴 파일은 무시합니다.

- 순서: `BULC_BRIDGE_URL` → 발견 파일 → `BULC_BRIDGE_HOST`/`BULC_BRIDGE_PORT`(기본 `127.0.0.1:8787`).
- 앱을 `BULC_BRIDGE_AUTH=sensitive|all` 로 실행하면 파일·실행 도구(또는 전부)에 토큰이 필요합니다. 서버는 발견 파일의 토큰을 그 주소에만 `Authorization: Bearer` 로 보냅니다. 발견 파일을 읽을 수 없는 환경에서는 `BULC_BRIDGE_TOKEN` 을 씁니다.
- 발견 파일을 쓰지 않는 구버전 앱이 다른 포트에서 돌면 `BULC_BRIDGE_URL`(예: `http://127.0.0.1:8790`)을 지정합니다. `bulc_connection_status` 가 연결 여부, 주소를 찾은 경로, "BULC 가 아닌 프로그램이 응답함", 앱과 내장 스냅샷의 도구 집합 차이를 알려 줍니다.

### 환경 변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `BULC_BRIDGE_URL` | — | 브리지 전체 주소(가장 우선), 예: `http://127.0.0.1:8790` |
| `BULC_BRIDGE_DISCOVERY_FILE` | 앱과 같은 위치 | 발견 파일 경로를 바꿈. `0` 이면 읽지 않음 |
| `BULC_BRIDGE_TOKEN` | — | 브리지 토큰(발견 파일 없이 `BULC_BRIDGE_AUTH` 앱에 연결할 때) |
| `BULC_BRIDGE_PORT` / `BULC_BRIDGE_HOST` | `8787` / `127.0.0.1` | 발견 파일이 없을 때 쓰는 주소 |
| `BULC_MCP_PROFILE` | `full` | `compact`: 로컬 도구 + `bulc_find_tools`·`bulc_call` 만 노출(도구 수 상한이 있는 클라이언트용) |
| `BULC_MCP_TOOLSETS` | — | `full` 에서 노출할 앱 도구 분류(쉼표): `project, arch, geometry, fire, ventilation, device, mesh, material, surface, output, query, evac, spr, hvac, draw, furniture, result, shape, shapeext, bim, pressure, expert, view, ontology` |
| `BULC_MCP_HIDE_TOOLS` | — | 숨길 도구(쉼표), 예: `project_new,sim_stop` |
| `BULC_MCP_HINTS` | `1` | `0` 이면 도구 설명 끝의 규칙 id 힌트를 붙이지 않음(힌트는 설명을 1,024자 넘게 늘리지 않음) |
| `BULC_MCP_MAX_DESCRIPTION` | — | 도구 설명 길이 상한(문자 수). 1,024자 제한이 있는 클라이언트는 `1024` |
| `BULC_MCP_CALL_TIMEOUT_MS` | `120000` | 앱 도구 호출 시간 제한(도면 분석·결과 읽기·열기 등 일부는 5분 이상) |
| `BULC_MCP_WATCH_MS` | `15000` | 앱 연결 감시 간격(`0` 이면 끔) |
| `BULC_MCP_ATTACH_IMAGES` | `1` | `0` 이면 `capture_view`·`shape_screenshot` 그림을 이미지로 첨부하지 않음 |
| `BULC_MCP_ALLOW_REMOTE` | `0` | `1` 이면 루프백이 아닌 브리지 주소 허용(권장하지 않음) |
| `BULC_MCP_ONTOLOGY_DIR` | 설정 폴더의 `BULC-MCP/ontology` | 사용자 온톨로지 팩 폴더(Windows `%APPDATA%\BULC-MCP\ontology`) |
| `BULC_MCP_ONTOLOGY_BUILTIN_DIR` | 패키지의 `knowledge/packs` | 내장 팩 폴더를 바꿈(시험용) |

### 도구

**이 서버의 로컬 도구** — 앱 없이도 동작하는 것은 ○ 로 표시했습니다.

| 도구 | 앱 없이 | 하는 일 |
|---|---|---|
| `bulc_connection_status` | ○ | 브리지 주소와 찾은 경로, 연결 여부, BULC 식별, 도구 수, 스냅샷과의 차이 |
| `bulc_knowledge_search` | ○ | 규칙 id·클래스·FDS 키·오류 번호·자유 낱말(한/영)로 지식 팩 검색 |
| `bulc_get_rules` | ○ | 영역·심각도·클래스·도구별 규칙 목록 |
| `bulc_plan_check` | ○ | 호출하려는 도구 순서를 규칙으로 점검(없는 도구·인자, 단위, XB 순서, HRR, 화원 지시, 바닥 개방, 재계산 누락, 헤드·단말 label, 도면 가져오기 dryRun, 실행 전 점검·확인, 피난 실행 순서 등) |
| `bulc_drawing_intake` | ○ | 도면 파일을 로컬에서 분류하고 플레이북·질문·도구 순서를 돌려줌. DXF 평면은 벽 중심선 후보 추출(구버전 앱용) |
| `bulc_check_deck` | ○ | FDS 6.10.1 덱 결정적 점검(파일·텍스트·앱의 현재 덱) |
| `bulc_mesh_advisor` | ○ | D* 와 셀 크기, 2·3·5 친화 IJK, 총 셀 수 |
| `bulc_find_tools` | ○ | 키워드로 앱 도구와 입력 스키마 찾기 |
| `bulc_call` | | (compact 프로필) 이름으로 앱 도구 호출 |
| `get_project_summary` | | 앱 프로젝트 짧은 요약(0.90 이상은 `project_info` 가 더 자세함) |
| `run_simulation` | | 모든 앱 버전용 실행 가드 — `validate_project` 를 먼저 돌려 오류가 있으면 실행하지 않음(0.90 이상은 `sim_preflight` → `sim_start` 권장) |

**온톨로지 팩 도구(14종, 모두 앱 없이 동작)** — 스프링클러 조항·규칙·제품·사례 같은 *분야 지식* 그래프를 다룹니다. 앱의 모델 온톨로지 도구(`onto_*`)와는 다른 것입니다.

| 도구 | 하는 일 |
|---|---|
| `bulc_onto_packs` | 불러온 팩(내장·사용자)과 노드·관계 수, 출처 상태별 수, 검증 결과 |
| `bulc_onto_search` | 한·영 낱말로 노드 찾기(분류·팩·출처 상태로 거르기) |
| `bulc_onto_describe` | 노드 하나의 요약·속성·출처·관계 |
| `bulc_onto_neighbors` · `bulc_onto_path` | 주변 노드(1–3단계), 두 노드 사이의 근거 경로 |
| `bulc_onto_rules_for` | 공간 유형·설치 조건에 적용되는 설계 규칙과 근거(상위 공간·하위 조건 포함) |
| `bulc_onto_check_layout` | 헤드 배치를 규칙의 매개변수로 검토 — 수평거리, 헤드 간 거리, 기둥·벽 이격, 부착면 거리, 조기반응형, 설비 방식, 동시 개방 유량, 덕트 하부, 살수 장애물 → PASS · FAIL · REVIEW · MANUAL · N/A |
| `bulc_onto_create_pack` | 사용자 팩 만들기 |
| `bulc_onto_upsert_node` · `bulc_onto_link` · `bulc_onto_remove` | 노드 추가·수정, 관계 추가, 삭제(사용자 팩만) |
| `bulc_onto_record_case` | 설계안과 BULC 해석 근거(가정 포함)를 사례로 기록 |
| `bulc_onto_build` | 검증하고 JSON · RDF/Turtle · 그래프 뷰어(`graph.html`)로 내보내기 |
| `bulc_onto_import` | 팩 폴더·YAML·JSON 가져오기(명령으로는 `bulc-mcp import-pack <폴더>`) |

**앱 도구(BULC 0.108 기준 298종)**: 프로젝트·실행·결과 25 · 건축 도면 3 · BIM 평면·IFC 10 · 형상 14 · 화재 6 · 경계 5 · 압력 존·누설·문 상태 7 · 장치·제어 14 · 격자 21 · 재료 6 · 표면 10 · 출력 10 · FDS 전문가 키 3 · 조회·점검 7 · 온톨로지 5 · 피난 20 · 스프링클러·물분무 33 · HVAC 21 · 층 7 · 가구 3 · 결과 뷰어 11 · 화면 보기 4 · Shape Studio 33 + 정의·배치·스케치 20.
도구마다 읽기 전용·파괴적·멱등 주석이 붙고, 실행 중인 앱에서만 동작하는 도구(열기·저장·실행·캡처 등)는 "Live app only" 로 표시됩니다.

### 지식 팩

| 종류 | 위치 |
|---|---|
| 온톨로지 | `bulc://knowledge/ontology` (YAML), `bulc://knowledge/ontology.jsonld`, 클래스별 `bulc://knowledge/class/{name}` |
| 규칙 | `bulc://knowledge/rules`, 영역별 `bulc://knowledge/rules/{domain}`, 하나씩 `bulc://knowledge/rule/{id}` |
| 플레이북 | `bulc://knowledge/playbooks/01-architectural-drawing-fire-aset` … `07-wildfire` |
| 용어집 | `bulc://knowledge/glossary` |
| FDS 6.10.1 키 | `bulc://knowledge/fds-6.10.1/keys`, 그룹별 `bulc://knowledge/fds-6.10.1/namelist/{group}` |
| 도구 카드 | `bulc://tools/{name}` (설명·스키마·주석·관련 규칙) |
| 라이브 | `bulc://project/summary`, `bulc://project/deck` (앱 필요) |
| 온톨로지 팩 | `bulc://ontology/index`, 팩 `bulc://ontology/pack/{id}`, 노드 `bulc://ontology/node/{id}` |
| prompts | `bulc-start`, `drawing-to-fire-aset`, `evacuation-rset`, `hvac-smoke-control`, `sprinkler-design`, `marine-water-spray-iso`, `wildfire`, `troubleshooting`, `review-fds-deck`, `sprinkler-ontology-design`, `build-ontology` |

LLM 이 지식 팩을 쓰는 방식:

1. **초기화 instructions** — 연결하면 서버가 핵심 규칙 11개(단위, 읽고 쓰기, 도면, 화원 지시, 실행 전 점검·확인, 결과 보고, 온톨로지 팩의 출처 상태)를 보냅니다.
2. **도구 설명의 규칙 힌트** — 앱 도구마다 관련 규칙 id 가 붙어 있어(`[bulc-mcp rules] VENT-002 …`) 모델이 `bulc_knowledge_search "<id>"` 로 원문을 찾습니다.
3. **계획 점검** — 여러 단계 작업 전에 `bulc_plan_check` 가 도구 순서를 규칙으로 점검해 오류·경고와 따를 플레이북을 돌려줍니다(앱 없이 동작).
4. **오류 응답의 안내** — 앱이 인자를 거절하거나 없는 도구를 부르면 결과에 규칙 id 와 실제 도구 이름을 덧붙입니다.
5. **prompts·resources** — 작업별 prompt 가 플레이북 전문과 그 규칙을 한 번에 넣어 줍니다.

자세한 내용은 [knowledge/README.md](knowledge/README.md) 를 보십시오.

### 온톨로지 팩(스프링클러 온톨로지 · 내 온톨로지)

- **내장 팩 `sprinkler`** — NFPC 103 · NFTC 103(2026년 시행 개정 반영), NFPC 203 · 609, 스프링클러헤드 형식승인 기준, NFPA 13(요지), FDS 6.10.1 문서·소스와 논문을 근거로, 조항 → 설계 규칙 → 공간 유형·설치 조건과 설비 방식·구성품·용어·현상을 이은 그래프입니다(노드 177개, 관계 521개). 규칙의 수치는 `params` 로 들어 있어, 배치 검토 도구는 코드가 아니라 팩의 값을 읽습니다.
- **출처 상태** — 모든 노드에 `verified`(원문·공식 공지로 확인) · `verify-recommended`(적용 전 원문 재확인) · `company-material`(회사 자료) · `simulation`(해석 결과) · `project-criterion`(프로젝트 판정 기준) · `draft`(초안) 가운데 하나가 붙고, 도구 결과에 함께 나옵니다. `verified` 가 아닌 값은 확정된 법규 문구가 아닙니다.
- **사용자 팩** — `%APPDATA%\BULC-MCP\ontology\<팩 id>\`(macOS `~/Library/Application Support/BULC-MCP/ontology`, Linux `~/.config/BULC-MCP/ontology`)에 두는 YAML 폴더입니다. 내장 노드와 같은 id 를 다시 정의하면 그 위에 덧씌워(overlay) 회사 기준으로 구체화할 수 있습니다. 덧씌운 노드는 도구 결과에 어느 팩의 값인지 함께 표시되고(근거 조항도 같음), 출처 없이 규칙의 문장·수치나 노드의 이름·요약·조항 문구를 덧씌우면 `draft` 로 내려갑니다. 출처를 붙여 내장 규칙의 수치를 바꾸면 결과에 `built-in limit_m 2.1 → 3.5` 처럼 바뀐 값이 함께 나옵니다. 같은 id 의 팩을 다시 가져오면(`overwrite`) 이전 팩을 `_backup` 폴더에 보관합니다. 내장 팩은 읽기 전용입니다. 형식은 [knowledge/packs/README.md](knowledge/packs/README.md) 에 있습니다.
- **폴더 이름과 파일 형식** — 폴더 이름이 팩 id 입니다. 소문자·숫자·`.`·`_`·`-` 가 아닌 이름이나 내장 팩 id(`sprinkler`)와 같은 이름의 폴더는 읽지 않고 `bulc_onto_packs` 와 `bulc-mcp doctor` 에 문제로 표시합니다. 모듈은 UTF-8(BOM 허용)로 저장합니다. CP949(ANSI)·UTF-16 파일은 오류로 알리고 읽지도, 고쳐 쓰지도, 가져오지도 않습니다. 한 팩의 문제 목록은 500건까지 보이고 나머지는 건수로 셉니다.
- **이름으로 찾기** — 내장 노드와 사용자 팩 노드가 같은 이름(이름·영문 이름·별칭)을 쓰면 어느 도구에서도 하나를 고르지 않고 후보와 팩을 보여 줍니다. 이때는 id 로 지정하십시오. `bulc_onto_record_case` 의 `overwrite` 는 설계안을 새로 주는 내용으로 바꿉니다(이전 관계와 검토 결과는 다시 주어야 남습니다).
- **쓰는 순서** — `bulc_onto_rules_for`(공간의 규칙과 근거) → 배치 → `bulc_onto_check_layout` → BULC `spr_*`·`sim_*` 로 수리계산·해석 → `bulc_onto_record_case`(설계안과 근거 기록) → `bulc_onto_build`(그래프 뷰어). prompts `sprinkler-ontology-design` 과 `build-ontology` 가 이 순서를 안내합니다.
- **배치 검토가 판정하지 않는 것** — 수평거리는 평면에서 재므로 벽을 통과한 거리입니다. 영역 안에 양쪽이 모두 바닥인 전고(全高) 벽이 있으면 수평거리 PASS 는 REVIEW 가 되며, 벽으로 나뉜 실은 각각 따로 영역(`area`)으로 검토해야 합니다. 수평거리 규칙이 선택되지 않으면 `area` 가 있든 없든 판정은 REVIEW 입니다. 규칙이 정한 덕트·선반·보 아래의 헤드와 개방형 헤드(감열부가 없는 종속 헤드 등)는 부착면 거리를 PASS·FAIL 로 판정하지 않고 REVIEW 로 돌립니다. 폐쇄형 헤드는 역할과 무관하게 부착면 거리를 잽니다. 동시 개방 유량은 규칙이 방수압을 정하면 급수 압력(`supply.pressure_MPa`)도 있어야 PASS 입니다. 장애물 종류는 column, wall, duct, shelf, beam, pipe, light 이고(기둥, 벽, 덕트, 선반, 보, 배관, 조명과 복수형도 인식), 그 밖의 종류는 거부합니다. `space_file` + `layout_file` 을 주면 파일이 배치를 정하고, 함께 준 `area`·`heads` 등의 인자는 쓰지 않았다고 결과에 적습니다.
- 배치 검토의 PASS 는 규칙 대조 결과일 뿐 인허가 판단이 아닙니다. 적용 전에 원문과 관할 기관의 기준을 확인하고, 성능은 BULC 해석으로 검증하십시오.

### 도면으로 작업하기

1. 도면을 PC 에 두고 **절대 경로**를 AI 에게 알려 줍니다(채팅 첨부 파일은 MCP 서버가 읽을 수 없습니다).
2. AI 가 `bulc_drawing_intake` 로 분류하고, 단위·축척·기준점·층고·최종 출구를 묻습니다.
3. **건축 평면도**: `arch_analyze_drawing` 이 벽·문·창·기둥·실명·층 표기를 인식하고 확인할 질문을 냅니다 → `arch_import_building` 을 dryRun(기본)으로 개수·크기를 보여 주고 → 동의하면 건물을 만듭니다(되돌리기 1단계). 그림이나 글자가 윤곽선인 PDF 는 AI 가 그림을 읽어 `arch_import_floorplan_report` 로 넣습니다.
4. **스프링클러 평면·배관 ISO**: `spr_analyze_drawing` → 열린 끝·참조선·모호한 항목 확인 → `spr_import_network`(먼저 dryRun) → 수리계산·펌프·검토.
5. 그 건물 위에서 화재(사용자가 정한 화원만), 피난, HVAC, 스프링클러 작업을 이어 갑니다. 실행은 `sim_preflight` → 조건 요약·확인 → `sim_start` 순서이고, 결과는 `fire_results_summary`·`fire_compute_aset`·`evac_get_results` 가 돌려준 값만 보고합니다.

합성 예제: [examples/](examples/) (평면 DXF, 물분무 ISO DXF, FDS 덱, 예시 세션).

### 개인정보와 보안

- 서버는 사용자 PC 에서만 실행되고 `127.0.0.1` 의 BULC 앱에만 연결합니다. 텔레메트리는 없습니다.
- 서버가 직접 읽는 파일은 사용자가 지정한 도면·덱과 앱의 발견 파일뿐이며, 어디에도 올리지 않습니다. 브리지 토큰은 그 앱 주소에만 보냅니다.
- `setup`·설치 프로그램은 이 PC 의 AI 앱 설정 파일에 `bulc` 항목만 넣고(바꾸기 전 백업), 다른 내용은 읽어 보내지 않습니다. 사용자 온톨로지 팩은 이 PC 에만 저장됩니다.
- 다만 **도구 결과(도면 인식 요약, 화면 캡처 포함)는 대화의 일부로 사용자가 쓰는 AI 공급자에게 전달됩니다.** 보안이 엄격한 도면은 로컬 LLM 을 쓰는 MCP 클라이언트를 검토하십시오.
- 자세한 내용: [PRIVACY_POLICY.md](PRIVACY_POLICY.md), [SECURITY.md](SECURITY.md)

### 문제 해결

| 증상 | 조치 |
|---|---|
| "BULC 앱에 연결할 수 없습니다" | 앱을 실행하고 `bulc_connection_status` 로 확인. 구버전 앱이 다른 포트에서 돌면 `BULC_BRIDGE_URL` 지정 |
| "BULC 가 아닌 프로그램이 응답합니다" | 다른 프로그램이 같은 포트를 씀 → 앱을 켜 두면 발견 파일로 찾음. 안 되면 앱을 빈 포트로 실행하고 `BULC_BRIDGE_URL` 지정 |
| "브리지 토큰이 필요합니다" | 앱이 `BULC_BRIDGE_AUTH` 로 실행됨 → 발견 파일을 읽을 수 있게 하거나 `BULC_BRIDGE_TOKEN` 설정 |
| 앱을 켰는데 도구 목록이 그대로 | 클라이언트가 `tools/list_changed` 를 지원하지 않으면 클라이언트를 다시 시작 |
| `Tool input error` | 앱이 인자를 검증한 결과입니다. 문구가 제안하는 인자 이름으로 다시 호출 |
| `project_*`·`sim_*`·`arch_*` 가 없음 | 0.88 이하 앱입니다. 앱을 업데이트하거나 규칙의 대안(파일 메뉴, `run_simulation`, 수동 벽 입력)을 따름(GEN-014, GEN-016, DRW-004) |
| 도구가 너무 많다는 오류 | `BULC_MCP_PROFILE=compact` 또는 `BULC_MCP_TOOLSETS` 사용 |
| AI 앱에 `bulc` 가 보이지 않음 | AI 앱을 완전히 종료했다가 다시 실행. `bulc-mcp doctor`(설치 프로그램: 시작 메뉴 › BULC MCP › 연결 점검)로 등록 상태 확인 |
| `setup` 이 "같은 이름의 다른 서버" 라며 건너뜀 | 예전에 손으로 넣은 `bulc` 항목이 있습니다. `--force` 로 바꾸거나(원래 파일은 백업됨) `--name bulc-mcp` 로 따로 등록 |
| 웹 ChatGPT·Gemini 웹 앱에서 쓰고 싶음 | 로컬 서버는 연결할 수 없습니다. ChatGPT 데스크톱 앱, Gemini CLI, Google Antigravity 를 쓰십시오 |

### 라이선스

이 서버의 코드와 지식 팩은 [MIT](LICENSE) 입니다. BULC 데스크톱 앱과 해석 엔진은 별도의 상용 라이선스로 제공되며 이 저장소에 포함되지 않습니다.
"BULC" 는 Meteor Simulation 의 상표이며, MIT 라이선스는 상표 사용권을 주지 않습니다. 인용한 외부 자료의 출처는 [NOTICE.md](NOTICE.md) 에 있습니다.

---

## English

### What it is

BULC MCP is a [Model Context Protocol](https://modelcontextprotocol.io) server. It lets the AI in an MCP client — the ChatGPT
desktop app, Gemini CLI, Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code and others — drive **the BULC desktop app running on the same PC** (a GPU fire simulator built on
FDS 6.10.1, with a 2D/3D building editor) in plain language.

- **Every app feature**: opening and saving projects, drawing recognition, geometry, Shape Studio, meshing, run settings, pre-flight
  checks, runs and progress, outputs, fires, materials, detectors and controls, sprinkler / water-spray networks with hydraulics, pump
  sizing and design review, HVAC ducts, evacuation set-up, runs and results, fire result summaries and ASET, the result viewer and
  screenshots, BIM floor plans with IFC import / export, pressure zones and leakage, FDS expert keys, view layers / hiding / camera focus / 3D smoke preview and ontology look-ups — **298 app tools** as of BULC 0.108, taken live from the app so new app versions bring new tools without reinstalling
  this server.
- **Work from drawings**: give the AI the local path of a DWG, DXF, PDF, image, ZIP bundle or IFC file. `bulc_drawing_intake`
  classifies it **on your PC** and returns the playbook. The app recognises architectural floor plans (walls, doors, windows, columns,
  room names) and builds the building (`arch_analyze_drawing` → `arch_import_building`), and turns sprinkler / water-spray piping
  drawings into pipe networks (`spr_analyze_drawing` → `spr_import_network`).
- **A knowledge pack that prevents mistakes**: an ontology (83 classes), 219 rules (condition → check → fix), 38 common LLM
  mistakes, seven playbooks, a Korean–English–FDS–tool glossary and an FDS 6.10.1 key reference, served as MCP resources, prompts and
  tools. Plans and decks are checked before acting (`bulc_plan_check`, `bulc_check_deck`).

- **One set-up for your AI apps**: the Windows installer (with its own Node.js runtime) or `bulc-mcp setup` finds the AI apps on
  the PC — ChatGPT desktop / Codex, Gemini CLI, Google Antigravity, Claude Desktop, Claude Code, Cursor, VS Code — and registers
  the server in each, backing up every configuration file first.
- **A sprinkler ontology, and your own**: a built-in knowledge graph that links code clauses → design rules → space types, with
  literature, components and phenomena, every node carrying a source status. The model queries it, checks a head layout against the
  rules' parameters (`bulc_onto_check_layout`) and builds user packs for your products, criteria, design cases and BULC evidence
  (14 `bulc_onto_*` tools that work without the app).

This repository contains no BULC application or solver source. The server is a thin client of the bridge the app opens on
`127.0.0.1`.

### What it can do, by domain

| Domain | Key tools | Flow |
|---|---|---|
| Project | `project_info`, `project_open`, `project_save`, `project_export_fds`, `project_undo`, `fds_apply_text`, `capture_view` | read → edit → save (overwrite only after consent) |
| Drawing → building | `arch_analyze_drawing`, `arch_import_building`, `arch_import_floorplan_report` | recognise → confirm → dry run → build (one undo step) |
| Fire & smoke | `set_mesh`, `add_fire`, `set_all_boundaries_open`, `output_add_tenability_slices`, `sim_preflight`, `sim_start`, `sim_status` | mesh → fire (user-given) → boundaries → outputs → check → consent → run |
| Results & ASET | `results_detect`, `fire_results_summary`, `fire_timeseries`, `fire_compute_aset` | peak HRR, detector times → ASET per exit at 1.8 m |
| Evacuation & RSET | `evac_add_agents_batch`, `evac_add_stair`, `evac_run`, `evac_status`, `evac_get_results` | place → stairs/routes → run → per-exit statistics, RSET |
| HVAC smoke control | `hvac_add_node`, `hvac_add_duct`, `hvac_run_calc`, `hvac_apply_to_fds` | network → airflow → FDS |
| Sprinkler & water spray | `spr_analyze_drawing`, `spr_import_network`, `spr_run_calc`, `spr_pump_sizing`, `spr_design_review`, `spr_apply_to_fds` | recognise / lay out → hydraulics → pump & review → FDS activation |

BULC 0.88 and older lack `project_*`, `sim_*`, `fire_*`, `evac_run`, `arch_*` and `capture_view`; the rules describe the fallbacks.

### Requirements

1. The **BULC desktop app** (licensed), running — 0.90 or later recommended (0.88 works with the smaller tool set). Installer:
   [Meteor-Simulation/bulc-releases](https://github.com/Meteor-Simulation/bulc-releases/releases/latest). The bridge is on by
   default (`BULC_BRIDGE=0` in the app's environment turns it off).
2. **Node.js 20+** — not needed with the Windows installer, which brings its own runtime.
3. An MCP client: the ChatGPT desktop app (also the Codex app, CLI and IDE extension), Gemini CLI, Google Antigravity, Claude
   Desktop, Claude Code, Cursor, VS Code … ChatGPT on the web (chatgpt.com) and the Gemini web app accept only remote (HTTPS) MCP
   servers, so a local server that works next to the BULC app cannot be connected there.

### Install

**Windows installer (recommended).** Download `BULC-MCP-Setup-<version>.exe` from [Releases](https://github.com/Meteor-Simulation/bulc-mcp/releases/latest) and run it — no admin rights,
no Node.js needed. Pick the AI apps on the "Connect AI apps" page (only installed apps are touched; each configuration file is backed
up as `<file>.bulc-mcp-backup`), then quit and restart those apps. The Start-menu group *BULC MCP* has the quick guide, *Reconnect AI
apps*, *Check connection* and the uninstaller (which removes only the entries pointing at this installation and keeps your ontology
packs). Silent use: `/VERYSILENT`, `/CLIENTS=chatgpt,gemini-cli`, `/NOCLIENTS`, `/LANG=korean|english`. Ontology packs placed in
`packs\<folder>\` next to the installer are imported during set-up. The installer is not code-signed: compare its SHA-256 with the
`.sha256` file of the release (`Get-FileHash`) and choose "More info › Run anyway" if Windows SmartScreen appears.

**One command (Node.js 20+, Windows / macOS / Linux).**

```bash
npx -y github:Meteor-Simulation/bulc-mcp setup            # register in the AI apps found (shows the changes and asks)
npx -y github:Meteor-Simulation/bulc-mcp setup --dry-run  # show the changes only
npx -y github:Meteor-Simulation/bulc-mcp doctor           # self-test, BULC app, registration per app, ontology packs
npx -y github:Meteor-Simulation/bulc-mcp uninstall        # remove only the entries that start this server
```

Client ids for `--clients`: `chatgpt` (`~/.codex/config.toml`, shared by the ChatGPT desktop app and Codex), `gemini-cli`
(`~/.gemini/settings.json`), `antigravity` (`~/.gemini/config/mcp_config.json`), `claude-desktop`, `claude-code` (through
`claude mcp add --scope user`), `cursor`, `vscode`. With `--profile auto` Claude apps get the full tool list and the others the
`compact` profile. Other options: `--only-detected`, `--name`, `--npx`, `--command`, `--server`, `--force`, `--yes`, `--json`,
`--report <html>`; exit codes 0 / 1 / 2 (partial). A configuration file that does not parse is never overwritten. The macOS and Linux
paths are covered by unit tests only, and whether the ChatGPT desktop app, Antigravity, Cursor and VS Code pick the entry up is
checked in those apps, not by this repository's tests.

**By hand.** Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "bulc": { "command": "npx", "args": ["-y", "github:Meteor-Simulation/bulc-mcp"] } } }
```

Claude Code: `claude mcp add bulc --scope user -- npx -y github:Meteor-Simulation/bulc-mcp`

Cursor / VS Code: same command; clients with a tool-count limit should set `BULC_MCP_PROFILE=compact`.
From source: `git clone`, `npm install` (builds in `prepare`), then run `node build/server.js`.

### Finding the app

No configuration is needed. When BULC (0.90+) opens its bridge it writes a **discovery file** `BULC/bridge.json` in the user's
config folder (`%APPDATA%\BULC\bridge.json` on Windows); this server reads the address, port and token from it — also when the app runs
on a port other than 8787. Files left behind by an app that has ended are ignored. Order: `BULC_BRIDGE_URL` → discovery file →
`BULC_BRIDGE_HOST`/`BULC_BRIDGE_PORT` (default `127.0.0.1:8787`). With `BULC_BRIDGE_AUTH=sensitive|all` in the app, the token from the
discovery file is sent as `Authorization: Bearer` to that address only; `BULC_BRIDGE_TOKEN` covers set-ups without the file. All
environment variables are listed in the Korean section above.

### Tools, knowledge and prompts

- Local tools: `bulc_connection_status`, `bulc_knowledge_search`, `bulc_get_rules`, `bulc_plan_check`, `bulc_drawing_intake`,
  `bulc_check_deck`, `bulc_mesh_advisor`, `bulc_find_tools` (all work without the app), `bulc_call` (compact profile),
  `get_project_summary`, `run_simulation` (guarded run for any app version).
- App tools carry read-only / destructive / idempotent annotations, "Live app only" marks, side-effect notes and, by default, a
  short list of related rule ids — never pushing a description past 1,024 characters.
- App pictures (`capture_view`) arrive as image content and structured results as `structuredContent`.
- Resources: `bulc://knowledge/{index, ontology, ontology.jsonld, rules, glossary, fds-6.10.1/keys}`, playbooks, templates
  `bulc://knowledge/rule/{id}`, `…/rules/{domain}`, `…/class/{name}`, `…/fds-6.10.1/namelist/{group}`, `bulc://tools/{name}`,
  live `bulc://project/summary` and `bulc://project/deck`, and the synthetic `bulc://examples/…`.
- Prompts: `bulc-start`, `drawing-to-fire-aset`, `evacuation-rset`, `hvac-smoke-control`, `sprinkler-design`,
  `marine-water-spray-iso`, `wildfire`, `troubleshooting`, `review-fds-deck`, `sprinkler-ontology-design`, `build-ontology`.

### Ontology packs (the sprinkler ontology, and your own)

- **Built-in pack `sprinkler`** (177 nodes, 521 relations): Korean fire codes NFPC 103 / NFTC 103 (with the amendments in
  force in 2026), NFPC 203 / 609, the sprinkler-head type-approval standard, NFPA 13 in outline, the FDS 6.10.1 documentation and
  source, and papers — as clauses → design rules → space types and installation conditions, plus system types, components, terms and
  phenomena. Rule values live in `params`, so the layout checker reads the pack, not numbers in code.
- **Source status on every node**: `verified` (read in the original or an official notice), `verify-recommended`,
  `company-material`, `simulation`, `project-criterion`, `draft`. Anything but `verified` is not confirmed code text.
- **Tools** (all work without the app; they are not the app's model-ontology tools `onto_*`): `bulc_onto_packs`, `bulc_onto_search`,
  `bulc_onto_describe`, `bulc_onto_neighbors`, `bulc_onto_path`, `bulc_onto_rules_for` (rules and their basis for a space or
  condition), `bulc_onto_check_layout` (coverage, head spacing, column / wall clearance, distance to the mounting surface,
  quick-response heads, system type, simultaneous flow, ducts, obstructions → PASS / FAIL / REVIEW / MANUAL / N/A),
  `bulc_onto_create_pack`, `bulc_onto_upsert_node`, `bulc_onto_link`, `bulc_onto_remove`, `bulc_onto_record_case` (a design case with
  its BULC evidence and assumptions), `bulc_onto_build` (validate, export JSON / RDF Turtle / a self-contained `graph.html` viewer),
  `bulc_onto_import` (also `bulc-mcp import-pack <folder>`).
- **User packs** are YAML folders under `%APPDATA%\BULC-MCP\ontology\<id>\` (macOS `~/Library/Application Support/BULC-MCP/ontology`,
  Linux `~/.config/BULC-MCP/ontology`; override with `BULC_MCP_ONTOLOGY_DIR`). Redefining a built-in node id overlays it, which is how
  a company pack specialises the base rules; tool results name the pack a value comes from (basis clauses too), and an overlay of a
  rule's statement or values, or of a node's name, summary or clause text, without a source of its own drops to `draft`. When a
  sourced overlay changes the values of a built-in rule, results say so, e.g. `built-in limit_m 2.1 → 3.5`. Importing a pack over
  one with the same id (`overwrite`) keeps the previous copy under `_backup`. Built-in packs are read-only. Format:
  [knowledge/packs/README.md](knowledge/packs/README.md).
  Resources: `bulc://ontology/index`, `bulc://ontology/pack/{id}`, `bulc://ontology/node/{id}`.
- **What the layout check does not judge**: coverage distance is measured in plan, also through walls. A full-height wall inside the
  area with floor on both sides turns a coverage PASS into REVIEW — check each enclosed room as its own `area`. With no coverage rule
  selected the result is REVIEW, with or without `area`. Heads under a duct, shelf or beam the rule lists, and open heads
  (dependent heads without a thermal element), are REVIEW for the mounting distance, never PASS or FAIL; a closed head is measured
  whatever its role. Simultaneous flow passes only with the
  supply pressure (`supply.pressure_MPa`) when the rule gives a pressure. Obstacle kinds are column, wall, duct, shelf, beam, pipe,
  light (plurals and the Korean words understood); other kinds are refused. With `space_file` + `layout_file` the files give the
  layout; inline `area`, `heads` and the like are not used, and the result says so.
- **Folder names and file format**: the folder name is the pack id. A folder whose name is not lower-case letters, digits, `.`, `_`
  or `-`, or is the id of a built-in pack (`sprinkler`), is not loaded and is reported by `bulc_onto_packs` and `bulc-mcp doctor`.
  Save modules as UTF-8 (a BOM is fine): a CP949 ("ANSI") or UTF-16 file is reported as an error and is never loaded, rewritten or
  imported. A pack lists up to 500 findings and counts the rest.
- **Names**: when a built-in node and a user-pack node share a name (label, English label or alias), no tool picks one; the result
  lists the candidates with their packs — give the id. `bulc_onto_record_case` with `overwrite` replaces the case with what is given
  now (earlier relations and check results stay only when given again).
- A PASS from the layout check is a rule comparison, not an approval: check the original text and your authority's requirements, and
  verify performance with a BULC run.

### Example session (synthetic)

```
user: Build a fire model from D:\work\office-plan-synthetic.dxf — ground floor, 3 m storey, exit on the south side.
→ bulc_connection_status · project_info · bulc_drawing_intake {"path": "D:\\work\\office-plan-synthetic.dxf", "purpose": "fire"}
→ arch_analyze_drawing {"filePath": "D:\\work\\office-plan-synthetic.dxf"} → mm, 5 walls, 2 doors, 1 window + questions
assistant: confirms units, origin, which door is the final exit and the fire scenario (no fire until the user gives one — GEN-015)
→ arch_import_building {"candidateId": "…", "story": 1} (dry run) → user agrees → … "dryRun": false
→ bulc_plan_check {...} → set_mesh · set_all_boundaries_open · add_fire · output_add_tenability_slices · set_time
→ sim_preflight → summary → user confirms → project_save → sim_start {"confirm": true} → sim_status … → fire_compute_aset
```

More in [examples/sessions](examples/sessions).

### Privacy and security

The server runs on your PC and talks only to the BULC app on `127.0.0.1`; no telemetry. It reads only the files you point it to
and the app's discovery file, and uploads nothing; the bridge token is sent only to that app. **Tool results (including drawing
summaries and screenshots) become part of your conversation with the AI provider you use** — consider an MCP client with a local
model for confidential drawings. See [PRIVACY_POLICY.md](PRIVACY_POLICY.md) and [SECURITY.md](SECURITY.md).

### Development

```bash
npm install
npm run check          # typecheck, build, tests, knowledge lint, public-content scan, licence check, package contents
npm run gen:examples   # regenerate the synthetic DXF examples
npm run build:installer   # Windows installer → dist/installer/ (needs Inno Setup 6; fetches the pinned Node.js runtime, SHA-256 checked)
node scripts/import-snapshot.mjs <export.json> --app-version X.Y.Z   # refresh the bundled tool snapshot
```

### License

The server code and the knowledge pack are [MIT](LICENSE). The BULC desktop app and its solvers are commercial software under a
separate licence and are not part of this repository. "BULC" is a trademark of Meteor Simulation; the MIT licence grants no
trademark rights. Sources cited by the knowledge pack are listed in [NOTICE.md](NOTICE.md).
