# 플레이북 07 — 산불(레벨셋 확산)·지형·불씨 해석

야외 산불을 BULC 로 계산하는 순서입니다. 지표면에서 불의 앞선(화염 전선)이 번지는 레벨셋 확산, 바람에 날려 새 불을 붙이는 불씨(ember), 풀·낙엽층 같은 식생 연료, 기체가 넘어 흐르는 지형을 다룹니다. 입력 키는 CPU FDS 6.10.1 과 같고, 계산은 GPU 엔진(solver `gpu`)으로 합니다.
예시는 BULC 튜토리얼 14장 예제(`ch14-hillfire-wildfire.fds`)와 같은 합성 데모입니다 — 가로 400 m·세로 200 m·높이 120 m 계산 영역, 높이 50 m 언덕(&GEOM ZVALS), 서풍 5 m/s, LEVEL_SET_MODE 4, Anderson 연료 모델 1, 5 s 점화, 해석 300 s.

## 0. 받을 것

| 항목 | 예시(합성) | 규칙 |
|---|---|---|
| 지형 | 격자점 높이 표(ZVALS), 삼각망(VERTS·FACES), 이진 형상 파일(.bingeom) 가운데 하나 — 높이를 지어내지 않습니다 | GEN-011 |
| 연료 | Anderson 연료 모델 번호(1∼13) 또는 사용자 연료 값(표면적 대 부피 비·연료층 높이·하중·충전율), 고사 연료 수분 | GEN-011 |
| 바람 | 풍속(m/s)과 풍향(바람이 불어오는 방위, 270° = 서풍) | GEN-011 |
| 점화 | 점화 구역(XB)과 시각(s) — 사용자가 정합니다 | GEN-015 |
| 결과 | 불 도착 시각 지도, 지형 위 높이의 온도·HRRPUV, 시계열 등 | — |

단위: 길이 m, 시간 s, 확산 속도 m/s, 연료 하중 kg/m², 수분 kg/kg, 불씨 열출력 kW.

## 1. 계산 방식 고르기

| 방식 | 입력 | 계산하는 것 | 맞는 경우 |
|---|---|---|---|
| 레벨셋 확산 | &MISC LEVEL_SET_MODE 1∼5 + &SURF VEG_LSET_* | 지표면의 2차원 장으로 불 앞선을 옮깁니다. 지표면 장만 풀어 넓은 지역을 적은 비용으로 계산합니다 | 넓은 지역의 확산·도착 시각 |
| 경계 연료 모델(BFM, boundary fuel model) | &SURF MASS_PER_VOLUME(kg/m³) + SURFACE_VOLUME_RATIO·DRAG_COEFFICIENT·SHAPE_FACTOR | 지표의 풀·낙엽층을 기체가 스며드는 다공질 층으로 보고 층 안의 열분해·항력을 계산합니다 | 연료층 안의 연소·풍속이 중요한 작은 영역 |
| 입자 식생 | &MATL PART_ID·NU_PART, &INIT BULK_DENSITY_FILE·BULK_DENSITY_FACTOR·DRY, &PART | 나무 수관처럼 공간에 퍼진 연료를 고체 입자로 계산합니다 | 수관·관목 |

- 레벨셋 확산 표면은 VEG_LSET_IGNITE_TIME < 1E6, VEG_LSET_FUEL_INDEX > 0, VEG_LSET_ROS_00 > 0, VEG_LSET_ROS_HEAD > 0 가운데 하나를 준 SURF 입니다. 이런 표면이 있으면 LEVEL_SET_MODE 가 꼭 있어야 합니다(SURF-007).
- BFM 과 입자 식생은 레벨셋 없이도 씁니다. 입자 식생은 &PART·&MATL·&INIT 를 함께 써야 하므로 덱 원문 편집(6단계의 fds_apply_text 경로)으로 넣습니다.

## 2. 영역·격자·경계

```
set_mesh {"ni": 160, "nj": 80, "nk": 48, "xb": [0, 400, 0, 200, 0, 120]}
set_all_boundaries_open {"faces": ["XMIN", "XMAX", "YMIN", "YMAX", "ZMAX"]}
set_time {"t_end": 300}
update_dump_config {"dt_slcf": 5, "dt_hrr": 1, "dt_devc": 1}
```

- 바닥(ZMIN)은 열지 않습니다. `set_all_boundaries_open` 을 인자 없이 부르면 바닥까지 엽니다(VENT-002).
- 다중 메시를 쓰면 메시 사이 셀 크기 비를 2 이하로 둡니다. 비가 2 를 넘어 GPU 엔진이 메시별 블록 격자로 풀 덱은 레벨셋과 함께 시작 단계에서 멈춥니다(SIM-015).
- 출력 주기는 T_END 보다 작게 둡니다(OUT-001).

## 3. 지형

지형은 세 형식이 있으며, 모두 GPU 엔진이 기체가 넘어 흐르는 고체(컷셀)로 계산하고 레벨셋 덱에서는 지표 높이로도 씁니다.

| 형식 | 덱 | 앱 표시 |
|---|---|---|
| 격자점 높이 표 | `&GEOM ID='terrain', SURF_ID='fuel', IJK=ni,nj, XB=x1,x2,y1,y2, ZVALS=… /` | 3D 화면에 윗면 삼각형으로 그리고, 저장할 때 원문을 그대로 다시 씁니다 |
| 삼각망 | `&GEOM IS_TERRAIN=.TRUE., VERTS=…, FACES=… /` | 원문 보존 |
| 이진 형상 파일 | `&GEOM BINARY_FILE='terrain.bingeom' /` — 파일은 .fds 와 같은 폴더에 둡니다 | 그리지 않고 원문 보존 |

지형을 만드는 전용 도구는 없습니다. 지형이 든 .fds 를 열거나, 덱 원문에 &GEOM 줄을 넣습니다(GEN-017).

```
project_open {"path": "D:/work/hill/hill.fds"}
list_geoms {}
```

```
preview_fds {"max_lines": 400}
fds_apply_text {"fdsText": "<preview_fds 결과에 &GEOM 지형 줄을 더한 전체 덱>", "dryRun": true}
fds_apply_text {"fdsText": "<같은 덱>", "dryRun": false}
list_geoms {}
```

- dryRun 결과의 changed 가 의도한 섹션(지형이면 geoms)뿐인지 확인한 뒤 적용합니다. 다른 섹션이 바뀌면 `sections` 로 좁힙니다.
- &GEOM 줄에 VOLUS(사면체) 키를 직접 쓰면 ERROR(101)로 멈춥니다. 사면체 형상은 BINARY_FILE 로 줍니다.
- 지형이 OPEN 인 옆면에 걸치면 경계 근처 결과가 CPU FDS 와 다를 수 있습니다(GEO-025). 이 안내는 앱 실행 창의 참고 정보(WF-TER-OPEN)로만 나오고 MCP 의 sim_preflight 결과에는 실리지 않으므로, list_geoms 의 범위와 열린 면을 직접 견줍니다.
- 지형이 없으면 지표는 수평 칸마다 위를 향한 가장 높은 고체면(계산 영역 바닥 또는 OBST 윗면)입니다.

## 4. 레벨셋 모드와 바람

```
list_expert_keys {"group": "MISC", "query": "LEVEL_SET"}
set_expert_settings {"group": "MISC", "set": {"LEVEL_SET_MODE": 4}}
set_expert_settings {"group": "WIND", "set": {"SPEED": 5, "DIRECTION": 270}}
get_expert_settings {"group": "MISC"}
```

| 모드 | 확산에 쓰는 바람 | 불이 기체에 주는 영향 | 복사 | 기체상 계산 |
|---|---|---|---|---|
| 1 | &WIND 로 준 바람 | 없음 | 끔 | 풀지 않음(속도 고정, 고체상만) |
| 2 | CFD 바람 | 없음 | 끔 | 사용자 점화가 처음 일어난 뒤부터 풀지 않음 |
| 3 | CFD 바람 | 없음 | 끔 | 계속 풂 |
| 4 | CFD 바람 | 연료 기체를 넣음 | 켬 | 계속 풂 |
| 5 | CFD 바람(McArthur 식은 &WIND 바람) | 연료 기체를 넣음 | 켬 | 계속 풂 |

- 모드는 사용자와 정합니다. 화염과 기류가 서로 영향을 주는 결과(열방출률·연기·더운 공기)가 필요하면 4·5 입니다.
- LEVEL_SET_MODE 가 0 보다 크면 FDS 와 같이 압력 존을 만들지 않습니다.
- 모드 1 과, 모드 2 의 점화 뒤에는 시간 간격이 처음 값으로 고정됩니다.
- 풍향은 바람이 불어오는 방위입니다. 270° 는 서풍이며 바람은 +x(동쪽)로 붑니다.
- 확산 속도 모델: 기본은 Rothermel 타원(LEVEL_SET_ELLIPSE=.TRUE.)입니다. 모드 2∼5 의 바람은 지표 위 6.1 m 의 CFD 속도입니다. McArthur 초지 식은 `set_expert_settings {"group": "MISC", "set": {"LEVEL_SET_ELLIPSE": false}}` 로 고르며 FDS 6.10.1 전용입니다. 머리 방향 속도는 VEG_LSET_ROS_HEAD × (0.165 + 0.534·|U|) × 0.523 이고, VEG_LSET_ROS_FLANK·ROS_BACK·WIND_EXP 는 이 식에서만 쓰입니다.
- 6.10.1 전용 키(VEG_LSET_ROS_HEAD·ROS_FLANK·ROS_BACK·WIND_EXP·TAN2, LEVEL_SET_ELLIPSE=.FALSE.)와 6.11.1 전용 키(VEG_LSET_WIND_RAMP·WIND_HEIGHT)를 섞지 않습니다(SURF-008). 어느 쪽 전용 키도 없으면 FDS 6.10.1 방식으로 계산합니다.

## 5. 연료 표면과 점화

```
add_surface {"id": "fuel", "color": "#00a000", "advanced": {"VEG_LSET_FUEL_INDEX": 1, "VEG_LSET_M1": 0.063}}
add_surface {"id": "ignition", "color": "#ff0000", "advanced": {"VEG_LSET_IGNITE_TIME": 5}}
list_surfaces {}
```

- 연료 모델 번호는 0∼13 의 정수입니다(0 = 사용자 연료). 사용자 연료에서 값을 주지 않으면 FDS 6.10.1 기본값 5000 1/m, 0.2 m, 1 kg/m², 충전율 0.01 을 씁니다.
- 지형이면 &GEOM 의 SURF_ID 를 연료 표면으로 둡니다(3단계). 지형이 없으면 지면 연료를 계산 영역 바닥의 VENT 나 OBST 윗면에 둡니다.
- 점화 구역은 점화 표면을 준 VENT 로 둡니다. 평지에서는 `add_vent` 로 바닥(z = 영역 바닥)에 둡니다. 지형 위 점화 VENT 는 덱 원문에 `GEOM=T` 를 붙여(예: `&VENT ID='VENT_01', SURF_ID='ignition', XB=85,105,70,130,0,0, GEOM=T /`) fds_apply_text 로 넣습니다. 겹치는 VENT 의 우선순위에 기대지 않도록 연료 VENT 와 점화 VENT 를 나누어 두는 편이 안전합니다.

```
add_vent {"id": "IGN", "surf_id": "ignition", "xb": [85, 105, 70, 130, 0, 0]}
```

- 점화 위치·시각과 연료 값은 사용자에게 받습니다. 받지 않은 값을 채우면 가정으로 표시합니다(GEN-011, GEN-015).

### 불씨

- 불씨를 낼 표면: `update_surface {"id": "fuel", "advanced": {"EMBER_YIELD": 0.05}}` 처럼 EMBER_YIELD(kg/kg)·EMBER_GENERATION_HEIGHT(m)를 줍니다. 그 표면의 PART_ID 입자가 불씨로 나갑니다. 값은 사용자 자료로 정합니다.
- 불씨가 될 입자 클래스: &PART EMBER_PARTICLE=.TRUE. 는 전용 도구가 없으므로 preview_fds → fds_apply_text 로 &PART 줄을 고칩니다(앱에서는 표면 편집기의 산불 칸 '불씨 입자').
- 불씨가 떨어져 착화할 지면 표면에 EMBER_IGNITION_POWER_MEAN(kW)을 줍니다. 착화는 계산 영역 바닥, OBST 윗면, 그 위의 VENT 에서만 판정하며 &GEOM 지형 면에서는 착화하지 않습니다(FIRE-020).
- 표면에서 불씨를 내는 일과 착화는 레벨셋 덱에서만 계산합니다.
- 불씨가 날아가는 거리는 CPU FDS 와 차이가 남아 있을 수 있습니다. 비거리가 결과에 중요하면 CPU FDS 6.10.1 로도 확인합니다.

### 경계 연료 모델

```
add_surface {"id": "grass", "advanced": {"MASS_PER_VOLUME": <kg/m³ 숫자>, "SURFACE_VOLUME_RATIO": <1/m 숫자>}}
```

MASS_PER_VOLUME 은 0(기본)보다 커야 다공질 층이 됩니다. 연료층의 재료·두께는 표면의 재료 층(layers)으로 줍니다. DRAG_COEFFICIENT(기본 2.8)·SHAPE_FACTOR(기본 0.25)는 근거가 있을 때만 바꿉니다. 값은 사용자 자료로 채웁니다(GEN-011).

## 6. 출력

### 레벨셋 경계 출력

```
add_bndf {"quantity": "FIRE ARRIVAL TIME"}
add_bndf {"quantity": "FIRE RESIDENCE TIME"}
add_bndf {"quantity": "LS SPREAD RATE"}
add_bndf {"quantity": "BURNING RATE"}
list_bndf {}
```

- FIRE ARRIVAL TIME(불 도착 시각, s)·FIRE RESIDENCE TIME(연소 지속 시간, s)·LS SPREAD RATE(확산 속도, m/s)는 LEVEL_SET_MODE > 0 덱에서만 기록합니다. 도착 시각 9×10⁵ s 이상은 '아직 불이 오지 않음' 표식입니다(OUT-005).
- BURNING RATE(kg/m²/s)는 레벨셋 덱에서 지표면 기둥의 연료 질량유속이며, 연소 결합 모드(4·5)가 아니면 FDS 와 같이 0 입니다.
- &GEOM 지형 면의 경계 파일(FDS 의 .be)은 쓰지 않습니다. 지표면의 직교 벽 윗면 값을 씁니다.

### 지형 위 슬라이스(AGL)

add_slcf 에는 AGL 인자가 없습니다. 덱 원문으로 넣거나, 사용자가 앱 출력 창에서 평면을 '지형 위 (AGL)' 로 고릅니다(GEN-017).

```
preview_fds {"namelist": "SLCF"}
preview_fds {"max_lines": 400}
fds_apply_text {"fdsText": "<전체 덱 + &SLCF QUANTITY='TEMPERATURE', ID='AGL_TEMPERATURE_2', AGL_SLICE=2. />", "dryRun": true, "sections": ["slcf_outputs"]}
fds_apply_text {"fdsText": "<같은 덱>", "dryRun": false, "sections": ["slcf_outputs"]}
list_slcf {}
```

- AGL_SLICE 는 지면에서 잰 높이(m, 0 이상)이며 PBX·PBY·PBZ·XB 가 필요 없습니다. CELL_CENTERED=.TRUE. 를 함께 쓰면 ERROR(961)입니다(OUT-009).
- 높이는 수평 칸마다 위를 향한 고체 벽(계산 영역 바닥, OBST 윗면)에서 잽니다. &GEOM 지형만 있는 덱에서는 슬라이스가 지형 면을 따르지 않을 수 있습니다.
- 기체 수량(TEMPERATURE, HRRPUV 등)과 LEVEL SET VALUE 를 쓸 수 있습니다. 슬라이스 수량은 GPU 지원 목록 안에서 고릅니다(OUT-002).
- 레벨셋 덱과 AGL 슬라이스가 있는 덱은 지면 높이 파일 `<CHID>_1.ter` 를 씁니다.

### 장치

- 레벨셋 장치 수량: FIRE ARRIVAL TIME, FIRE RESIDENCE TIME, LS SPREAD RATE, U_LS, V_LS, LEVEL SET VALUE, BURNING RATE, 연소 결합 덱의 지표면 MASS FLUX. 점 장치는 그 수평 위치의 지표 기둥 값이고, XB 장치는 MAX·MIN·MEAN·SURFACE INTEGRAL 과 최댓값·최솟값 위치 MAXLOC X/Y/Z·MINLOC X/Y/Z 를 씁니다. `add_device` 로 넣습니다.
- 입자 식생 장치: SURFACE DENSITY(kg/m²)·MASS FLUX(kg/m²/s)·OXIDATIVE HRRPUA(kW/m²)에 part_id(식생 &PART), xb, spatial_statistic 을 줍니다.

### NanoVDB 3D 장 출력

```
set_run_options {"solver_type": "gpu", "nvdb": {"enabled": true, "dt": 0, "fields": ["temperature", "hrrpuv", "u", "v", "w"]}}
```

- GPU 엔진(solver `gpu`) 전용이고 기본은 꺼짐입니다. 켜면 케이스 폴더의 `<CHID>_nvdb/` 에 프레임마다 .nvdb 파일 하나와 manifest.json 을 씁니다. dt 0 은 &DUMP DT_PL3D 를 씁니다.
- 장은 14개(temperature·u·v·w·hrrpuv·soot·smoke_density·o2·co2·co·fuel·h2o·visibility·devices)이며, fields 를 비우면 전부 씁니다. 장을 줄이면 파일이 작아집니다.
- 설정은 .bulc 에 저장되고, 앱 실행 창에서 GPU (CUDA) 로 실행할 때 엔진에 넘어갑니다. 앱 0.108.0 의 sim_start 는 이 설정을 엔진에 넘기지 않으므로, NanoVDB 파일이 필요하면 사용자에게 앱의 실행 창에서 실행해 달라고 요청합니다.

### 실행 기록

GPU 엔진은 실행할 때마다 입력 파일 폴더에 `<CHID>_run.json` 을 남깁니다(상태, 엔진 판, GPU, 드라이버, 입력 파일과 sha256, 시작·끝 시각, 실행 시간). 상태는 running 에서 시작해 completed·stopped_by_user·stopped_by_ctrl·error·cpu_fallback·tga_completed·panic 가운데 하나로 바뀝니다. running 으로 남아 있으면 계산 중이거나 비정상 종료된 것입니다. 결과 창의 '실행 기록' 칸이 이 파일을 보여 주며, CPU FDS 결과에는 없습니다.

## 7. 점검과 실행

앱의 덱 점검은 산불 조합을 일부만 봅니다. 먼저 아래를 직접 확인합니다.

| 확인 | 방법 | 규칙 |
|---|---|---|
| 확산 표면이 있으면 LEVEL_SET_MODE 1∼5 | `get_expert_settings {"group": "MISC"}`, `list_surfaces {}` | SURF-007 |
| 판 전용 키가 섞이지 않음 | sim_preflight 의 deck.deckErrors 에 WF-LS-MIXED 가 없는지 | SURF-008 |
| AGL 슬라이스에 CELL_CENTERED 없음 | `preview_fds {"namelist": "SLCF"}` | OUT-009 |
| 엔진은 gpu, 메시 해상도 비 2 이하 | `list_meshes {}` | SIM-015 |
| 불씨 착화 지면이 GEOM 지형뿐이 아님 | list_surfaces·list_geoms | FIRE-020 |
| 지형이 OPEN 옆면에 걸치는지 | list_geoms·list_vents | GEO-025 |

```
validate_project {}
sim_preflight {"solver": "gpu"}
```

- sim_preflight 의 `ok` 와 `errors` 를 보고, `deck.deckErrors` 도 따로 봅니다. 앱 실행 창 점검의 오류(WF-LS-MIXED 등)는 여기에 실리며 ok 판정과 별개입니다.
- 오류를 고친 뒤 조건(영역·격자, 모드, 바람, 연료, 점화, 해석 시간, 엔진)을 요약해 사용자 확인을 받습니다(GEN-016).

```
sim_start {"confirm": true, "solver": "gpu"}
sim_status {}
sim_log_tail {"lines": 120, "grep": "WARNING|ERROR"}
```

- 컷셀 전용 엔진(gpu_cutcell)은 레벨셋 덱을 계산하지 않고 시작 단계에서 멈춥니다. 산불 덱은 solver `gpu` 로 실행합니다(SIM-015).
- 시작 로그는 고른 레벨셋 판(6.10.1·6.11.1)과 근거가 된 키를 한 줄로 적습니다. sim_status 로 nan=0·Tmax ≤ 2500 K·|u| < 50 m/s 를 확인합니다(SIM-007).
- 레벨셋 덱도 이어서 계산할 수 있습니다(`sim_start {"confirm": true, "solver": "gpu", "restart": true}`). 입자 수 상한(MAXIMUM_PARTICLES)을 바꾸었으면 재시작을 거부합니다.

## 8. 결과 보기

```
results_detect {}
fire_results_summary {}
fire_timeseries {"file": "hrr", "columns": ["HRR"]}
results_open {}
result_get_state {}
result_set_active_dataset {"id": "bndf-<n>"}
result_set_legend_range {"min": 0, "max": 300}
capture_view {"view": "result"}
```

- 결과 트리에서 지형 위 슬라이스는 "<수량> (<단위>) — AGL 2 m" 처럼 높이를 붙여 보입니다. id 는 result_get_state 의 datasets 에서 읽습니다(GEN-008).
- FIRE ARRIVAL TIME 의 9×10⁵ s 이상 값은 결과 뷰어가 범례 범위에서 뺍니다. 범례를 직접 정할 때는 해석 시간 안의 범위로 둡니다(위 예의 0∼300 s).
- 보고에는 도구가 돌려준 값만 씁니다(LLM-028).

## 9. 엔진별 지원

| 기능 | GPU 엔진(gpu) | 컷셀 전용 엔진(gpu_cutcell) | CPU FDS 6.10.1(cpu_openmp) |
|---|---|---|---|
| 레벨셋 모드 1∼5 | 지원(6.10.1·6.11.1 두 판의 입력, 판 전용 키가 없으면 6.10.1) | 시작 단계에서 멈춤 | 지원(6.11.1 전용 키는 읽지 못함) |
| 불씨 | 지원(GEOM 지형 면에서는 착화 없음 — FDS 와 같음) | — | 지원 |
| 경계 연료 모델 | 지원 | 지원(BOILING_TEMPERATURE·SURFACE_OXIDATION_MODEL·HEAT_TRANSFER_MODEL 은 경고하고 뺌) | 지원 |
| 입자 식생 | 지원 | — | 지원 |
| 기체상 지형(ZVALS·IS_TERRAIN·BINARY_FILE) | 지원(컷셀) | 지원 | 지원 |
| 지형 위 슬라이스(AGL_SLICE) | 지원 | — | 지원 |
| NanoVDB·실행 기록 | 지원(NanoVDB 는 기본 꺼짐) | — | 없음 |

'—' 는 이 플레이북의 자료에서 확인하지 않은 칸입니다. 컷셀 전용 엔진은 VENT 유입의 RAMP_V·TMP_FRONT 와 MIRROR 경계를 아직 FDS 와 같이 처리하지 않으므로, 산불 덱은 GPU 엔진으로 실행합니다(SIM-009).

## 10. 보고에 넣을 것

- 방식(레벨셋 모드·확산 모델, BFM, 입자 식생), 연료 값과 출처, 바람, 점화 위치·시각, 지형 자료의 출처와 형식.
- 엔진과 판: solver, 시작 로그의 레벨셋 판 줄, `<CHID>_run.json` 의 엔진 판·상태.
- 결과: 불 도착 시각 지도, 지형 위 슬라이스, HRR 시계열 — 도구가 돌려준 값만.
- 한계: 지형이 OPEN 경계에 걸침(GEO-025), GEOM 지형 위 불씨 착화 없음(FIRE-020), 불씨 비거리 차이, GEOM 지형만 있는 덱의 AGL 슬라이스.

## 11. 흔한 실수

| 실수 | 규칙 |
|---|---|
| 확산 표면을 만들고 LEVEL_SET_MODE 를 주지 않음(ERROR 305) | SURF-007 |
| 6.10.1 전용 키와 6.11.1 전용 키를 한 덱에 섞음 | SURF-008 |
| 산불 덱을 gpu_cutcell 로 실행, 메시 해상도 비 2 초과 | SIM-015 |
| add_slcf 로 AGL 슬라이스를 만들려 함 / AGL 슬라이스에 CELL_CENTERED | OUT-009 |
| 불씨 착화 연료를 GEOM 지형에만 둠 | FIRE-020 |
| 바닥(ZMIN)까지 OPEN 으로 엶 | VENT-002 |
| 풍향을 바람이 불어 가는 쪽으로 입력 | — |
| 지형 높이·연료 값을 지어냄 | GEN-011 |
