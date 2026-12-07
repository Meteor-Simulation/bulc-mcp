# 온톨로지 팩 — 스프링클러 기준·근거·설계 규칙을 잇는 지식 그래프

이 폴더에는 BULC MCP 서버가 읽는 **도메인 온톨로지 팩**이 있습니다. 팩은 법규·조항, 논문, 설비 방식과 구성품, 현상, 설계 규칙,
공간 유형과 설치 조건, 성능 지표와 판정 기준을 **노드와 관계**로 묶은 YAML 파일 묶음입니다. LLM 은 `bulc_onto_*` 도구로 팩을 검색하고,
공간에 적용되는 규칙을 모으고(`bulc_onto_rules_for`), 헤드 배치를 규칙의 수치로 검토합니다(`bulc_onto_check_layout`).

앱 자체의 모델 온톨로지(`onto_search`, `onto_describe` 같은 앱 도구, `knowledge/ontology.yaml`)와는 다른 것입니다. 그쪽은 BULC 프로젝트
모델(층·격자·장치·배관망 …)의 구조이고, 이 팩은 그 모델로 무엇을 어떤 근거로 설계해야 하는지에 관한 도메인 지식입니다.

## 들어 있는 팩

| 팩 | 폴더 | 내용 |
|---|---|---|
| `sprinkler` | `sprinkler/` | 스프링클러 기본 팩. NFPC·NFTC 103, NFPC 203(전기차 충전구역 감지기), NFPC 609(창고), 헤드 형식승인 기준, NFPA 13(참고), 스키핑·감열부 냉각·전기차 화재 문헌, FDS 6.10.1 감열부 모델, 설계 규칙과 BULC 도구·규칙 연결 |

`sprinkler/` 의 파일은 이름 순서로 읽힙니다.

| 파일 | 내용 |
|---|---|
| `00_meta.yaml` | 어휘: 팩 정보, 클래스(접두어), 관계, 출처 상태 |
| `10_regulations.yaml` | 기관, 법규·기준(REG), 조항(CL) |
| `11_literature.yaml` | 논문·기술 문헌(PAPER)과 발행 기관 |
| `20_systems_components.yaml` | 설비 방식(SYS)과 구성품(COMP) |
| `21_phenomena.yaml` | 현상(PHEN)과 전문 정보(EXP) |
| `22_terms.yaml` | 용어(TERM): RTI, K, 표시온도, 기준개수, 방수압 … |
| `30_rules.yaml` | 설계 규칙(RULE) — 기계 검토 수치 포함 |
| `31_spaces.yaml` | 공간 유형(SPACE)과 설치 조건(COND) |
| `40_bulc.yaml` | BULC 제품, 성능 지표(MET)·판정 기준(CRIT), 해석·수리계산 규칙 |

## 형식

팩은 UTF-8 YAML 파일이 든 폴더입니다(최상위에 `*.yaml` 이 없고 `src/*.yaml` 이 있으면 `src/` 를 팩으로 봅니다).
`module: meta` 파일 하나가 어휘를 정하고, 나머지 파일은 `nodes:` 목록을 가집니다.

```yaml
module: rules
nodes:
  - id: RULE:COV-2P1                  # <접두어>:<이름>, 접두어는 클래스의 prefix
    class: DesignRule
    label: "수평거리 2.1 m 이하(일반·전기차 충전구역)"
    label_en: "Horizontal distance ≤ 2.1 m"
    aliases: ["살수 반경"]
    summary: "1–3 문장의 한국어 설명입니다."
    props:
      statement: "규칙 한 문장."
      params: {limit_m: 2.1, grid_m: 0.05}   # 숫자 키에는 단위 접미사(_m, _mm, _Lmin, _MPa, _bar, _C, _s, _kW, _m2, _m3)
      severity: error                        # error | warning | info
      check: coverage                        # 기계 검토 종류 또는 null
      bulc_tools: [spr_auto_layout]          # BULC 앱 도구 이름
      bulc_rules: [SPR-051]                  # knowledge/rules.yaml 의 규칙 id
    source: {title: "NFTC 103 2.7.3", ref: "국립소방연구원공고 …", url: "https://…", retrieved: "2026-12-07", status: verified}
    rel:
      - [based_on, CL:NFTC103-2-7-3]
      - {type: applies_to, target: SPACE:EV-Charging-Zone, note: "선택 메모"}
```

- id 문법: `^[A-Z][A-Z0-9]*:[A-Za-z0-9][A-Za-z0-9._-]*$`. 클래스와 접두어, 관계 이름은 `sprinkler/00_meta.yaml` 에 있습니다.
- 관계는 정방향 이름만 씁니다(`produced_by`, `is_a`, `part_of`, `located_in`, `applies_to`, `based_on`, `requires`, `mitigates`, …).
  역방향(`produces`, `has_kind` …)은 도구가 거꾸로 따라갈 때 쓰는 표시 이름입니다.
- 공간 계층: `is_a`(종류), `located_in`·`part_of`(위치). `bulc_onto_rules_for` 는 질의한 공간에서 위로(상위 공간·종류) 올라가고,
  공간 유형이면 그 안의 공간·조건으로 내려가며 `applies_to` 규칙을 모읍니다. 예: `SPACE:EV-Charging-Zone-UG` →
  `SPACE:EV-Charging-Zone`, `SPACE:Underground-Carpark` → `SPACE:Sprinklered-Space`(모든 공간 유형의 상위, 공통 규칙). 구조 조건
  (`COND:Fire-Resistive` 등)과 장애물 천장부(`SPACE:Obstructed-Ceiling`: 보·덕트·배관 조건)는 여러 공간에 생기므로 특정 공간 아래에
  두지 않았습니다. 해당하면 질의에 함께 줍니다.
- **수평거리 검토에는 조건이 필요합니다.** 수평거리 한계는 구조와 용도로 정해지므로, 배치 검토(`bulc_onto_check_layout`)에서
  `coverage` 규칙이 적용되려면 구조 조건(`COND:Fire-Resistive` 2.3 m, `COND:Other-Structure` 2.1 m, `COND:Special-Combustibles` 1.7 m)이나
  한계를 정하는 공간 유형(`SPACE:EV-Charging-Zone` 2.1 m, `SPACE:Stage` 1.7 m)을 `space` 에 함께 주어야 합니다. 지하주차장·창고만 주면
  수평거리 규칙이 없어 검토 대상(REVIEW)이 됩니다(창고의 값은 `RULE:WH-COV` 참고). 여러 수평거리 규칙이 겹치면 가장 작은 값이 우선합니다.
- 기계 검토 종류(`props.check`)와 읽는 수치: `coverage {limit_m, grid_m}`, `skip_pairs {min_spacing_m}`,
  `clearance {clear_radius_m, wall_clear_m}`, `attach {max_m, review_roles, review_under_kinds}`, `qr_heads {head_type, rti_max}`,
  `system_type {system, otherwise}`, `zone_flow {q_head_Lmin, p_MPa}`, `duct_below {width_limit_m}`,
  `obstruction {spacing_factor, defer_wider_than_m}`. `otherwise: review` 는 설비 방식이 다를 때 불합격 대신 단서 검토(REVIEW)로,
  `review_under_kinds` 는 덕트·선반·보 아래 헤드를 천장 기준 불합격 대신 검토로 돌리고, `review_roles` 는 감열부가 없는
  헤드(개방형 종속 헤드 등)의 역할 이름으로 검토 항목에 표시됩니다(폐쇄형 헤드는 역할과 무관하게 부착면 거리를 잽니다).
  `defer_wider_than_m` 은 그보다 넓은 장애물을 덕트 규칙에 넘기는 값입니다. 그 밖의 규칙은 `check: null` 이며
  검토 결과에 사람이 확인할 항목(MANUAL)으로 나옵니다. 검토는 언제나 규칙의 `params` 값으로 하고 코드 안의 숫자를 쓰지 않습니다.

## 출처 상태 / Source status

모든 노드는 `source.status` 를 가집니다. 답할 때 노드 id 와 출처 상태를 함께 말하고, `verified` 가 아닌 값을 확인된 기준 원문처럼 말하지 않습니다.

| status | 뜻 | 쓰는 법 |
|---|---|---|
| `verified` | 원문 또는 공식 공지로 확인(`url`, `retrieved` 기록) | 확인 날짜 이후 개정이 있을 수 있으니 적용 시점의 현행 원문과 경과조치를 확인 |
| `verify-recommended` | 널리 알려진 내용, 원문 재확인 권장(유료 표준·일반 지식) | "원문 확인 필요"를 붙여 인용 |
| `company-material` | 제조사·회사 자료(자체 주장 포함) | 회사 자료라고 밝혀 인용 |
| `simulation` | BULC 시뮬레이션 결과(가정 조건 명시) | 가정 조건과 함께만 인용 |
| `project-criterion` | 과제·프로젝트가 정한 판정 기준 | 그 프로젝트 안에서만 |
| `draft` | 초안(검토 의견·추론·결과 대기) | 확정된 사실로 쓰지 않음 |

기본 팩의 국내 기준 값은 2026-12-07 국가법령정보센터(law.go.kr) 행정규칙 원문으로, FDS 값은 FDS 6.10.1 공식 저장소의 문서와
소스 코드(`Source/read.f90`)로 확인했습니다. 문서와 소스가 다르면 소스(실제 동작)를 따랐습니다(예: `ACTIVATION_TEMPERATURE` 는 사용자 안내서가
74 °C로 적지만 기본값이 없어 생략하면 ERROR(934)). 논문은 초록이나 공개 본문을 읽은 것만 `verified` 이고, 서지만 확인한 문헌은
`verify-recommended` 입니다. NFPA 13 같은 유료 표준은 본문을 싣지 않고 널리 알려진 값만 `verify-recommended` 로 적었습니다.
조항 번호나 값을 확인하지 못한 것은 넣지 않았습니다. 2026.3.1 시행 개정(지하주차장 습식, 전기차 충전구역)처럼 시행일이 있는 규정은
경과조치(NFTC 103 1.5 등)에 따라 그 전에 건축허가 등을 신청·신고한 대상에는 종전 기준이 적용되므로, 프로젝트의 허가·신고 시점을 확인하십시오.

## 사용자 팩 더하기 / Adding a user pack

회사 제품, 사내 기준, 설계 사례와 시뮬레이션 근거는 **사용자 팩**에 둡니다. 기본 팩은 읽기 전용입니다.

- 위치: 환경 변수 `BULC_MCP_ONTOLOGY_DIR`, 없으면 설정 폴더의 `BULC-MCP/ontology/` — Windows `%APPDATA%\BULC-MCP\ontology\`,
  macOS `~/Library/Application Support/BULC-MCP/ontology/`, Linux `$XDG_CONFIG_HOME/BULC-MCP/ontology/`(없으면 `~/.config/…`).
  팩마다 `<폴더>/<pack-id>/` 하나이며, 내보내기 결과는 `<pack-id>/dist/` 에 생깁니다. 파일을 고치면 다음 호출에 다시 읽습니다.
- 도구로 만들기: `bulc_onto_create_pack` → `bulc_onto_upsert_node`(새 노드는 기본 `draft`) → `bulc_onto_link` →
  `bulc_onto_build`(검증 후 `dist/` 에 JSON·Turtle·그래프 뷰어). 설계 사례와 BULC 해석 근거는 `bulc_onto_record_case` 로 남깁니다.
- 가져오기: 이미 있는 팩 폴더(또는 `src/`), YAML 파일 하나, 내보낸 `<id>.json` 은 `bulc_onto_import {path}` 나
  `node build/server.js import-pack <폴더>` 로 사용자 폴더에 넣습니다. 덮어쓰려면 `overwrite`.
- 덮어쓰기(overlay): 기본 팩과 같은 id 를 사용자 팩에서 다시 정의하면 클래스가 같아야 하고, 글자 값은 바뀌며 `props` 는 키 단위로
  합쳐지고 `aliases`·`rel` 은 더해집니다. 그래서 기본 조항·규칙(`CL:NFPC103-10-3`, `RULE:COV-2P1`, `SPACE:EV-Charging-Zone` …)을 그대로
  가리키거나 회사 조건으로 좁힐 수 있습니다. 관계는 불러온 모든 팩의 노드를 가리킬 수 있습니다.
- 사용자 팩의 meta 는 클래스·관계를 생략하면 기본 어휘를 쓰고, 필요하면 자기 클래스·관계를 더할 수 있습니다.

```yaml
# <사용자 폴더>/acme-sprinkler/00_meta.yaml
module: meta
meta: {id: acme-sprinkler, title: "ACME 스프링클러 사내 기준", version: "0.1.0", requires: [sprinkler]}
```

```yaml
# <사용자 폴더>/acme-sprinkler/30_rules.yaml
module: rules
nodes:
  - id: RULE:ACME-QR-ALL
    class: DesignRule
    label: "주차장 전 구역 조기반응형(사내 기준)"
    summary: "사내 기준으로 주차장 전 구역에 조기반응형 헤드를 씁니다."
    props: {statement: "주차장 전 구역에 조기반응형 헤드를 쓴다.", params: {head_type: "quick-response"}, severity: warning, check: qr_heads}
    source: {title: "ACME 설계 지침", ref: "사내 문서", retrieved: "2026-12-07", status: project-criterion}
    rel:
      - [applies_to, SPACE:Underground-Carpark]
      - [based_on, RULE:QR-EV]
```

## 고칠 때 / Editing the built-in pack

1. 출처를 먼저 확인합니다. 값은 원문으로 확인한 경우에만 `verified` 와 `url`·`retrieved` 를 적고, 아니면 `verify-recommended` 로 적거나 넣지 않습니다.
2. 노드에는 `label`, `label_en`, `summary`, `source` 와 관계를 둡니다(고립 노드 금지). 규칙은 근거(`based_on`)와 대상(`applies_to`)을 잇습니다.
3. `bulc_tools` 는 `src/tools-snapshot.json` 에, `bulc_rules` 는 `knowledge/rules.yaml` 에 있는 이름만 씁니다.
4. `npm run build` 뒤 `npm run lint:knowledge` 로 팩을 검증합니다(`scripts/lint-packs.mjs`).
5. 제품명·고객명·현장명·개인 정보·로컬 경로를 넣지 않습니다. 회사·프로젝트 자료는 사용자 팩에 둡니다.

---

*English summary: this folder holds the domain ontology packs that the `bulc_onto_*` tools load — YAML knowledge graphs of codes and
clauses, literature, system types and components, phenomena, terms, design rules with machine-checkable parameters, space types and
installation conditions, metrics and criteria. The built-in `sprinkler` pack covers NFPC/NFTC 103, NFPC 203 (EV charging zones),
NFPC 609 (warehouses), the Korean head type-approval standard, NFPA 13 (reference only), skipping and link-cooling literature, EV fire
tests and the FDS 6.10.1 link model, and links rules to BULC tools (`spr_*`) and BULC knowledge rules (`SPR-0xx`). Every node carries a
source status (`verified` = checked against the official text on the recorded date — for FDS, the 6.10.1 documents and source code;
for papers, the abstract or open full text; `verify-recommended`, `company-material`, `simulation`, `project-criterion`, `draft` must
not be presented as confirmed code text). A coverage (horizontal-distance) check needs a structure condition (`COND:Fire-Resistive`,
`COND:Other-Structure`, `COND:Special-Combustibles`) or a space type that fixes the limit (EV charging zone, stage) in the query;
otherwise the checker asks for it. Built-in packs are read-only; put company
products, in-house criteria, design cases and simulation evidence in a user pack under `BULC_MCP_ONTOLOGY_DIR` or the config folder
(`BULC-MCP/ontology/<pack-id>/`). A user pack may overlay a built-in node by reusing its id with the same class (scalars replaced, props
merged, aliases and relations unioned). Validate with `npm run lint:knowledge` after `npm run build`.*
