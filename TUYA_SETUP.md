# 🚪 HL105 투야(Tuya) 자동문 연동 설정 가이드 (v18.16)

HL105 액자와 남는 폰 리모컨에서 **거실문(자동문 1 · 자동 오픈)**, **현관문(자동문 2 · Curtain Motor Battery Version 3 / 커튼 모터 V3)** 을 `열기 · 멈춤 · 닫기` 로 제어하는 방법입니다. (v18.15부터 화면 표시 이름은 거실문 · 현관문 · v18.16부터 액자에서는 달력 다음 **4번 🚪 자동문 페이지**와 **홈 메인 화면 🚪 자동문 버튼**으로 열고, 거실문에도 멈춤 버튼이 있습니다)

> ⚠️ **이 저장소는 공개(GitHub Pages)입니다.** Access ID · Access Secret · Device ID · 보안 토큰은 절대 파일에 적거나 커밋하지 마세요.
> 비밀값은 **Cloudflare Worker 환경 변수**와 **액자 브라우저 `localStorage`** 에만 저장됩니다.

구성: `액자(index.html) ──▶ Cloudflare Worker(tuya-worker.js) ──▶ 투야 Cloud OpenAPI ──▶ 자동문 2대`
남는 폰(`qr-relay.html`)은 기존 ntfy 릴레이로 액자에 `{"cmd":"door",...}` 만 보내고, 액자가 Worker 로 전달합니다. (폰에는 Worker 주소를 넣지 않아도 됩니다.)

---

## 1. 투야 개발자 콘솔에서 값 4개 확인

1. <https://iot.tuya.com/> 에서 무료 회원가입 · 로그인 (Smart Life 앱 계정과 별개 계정이어도 됩니다)
2. `Cloud → Development → Create Cloud Project`
   - 이름 아무거나(예: `HL105`), **Data Center** 는 계정 국가에 맞게 선택 (한국은 보통 `Western America` = `us`, 안 되면 `Central Europe` = `eu` / `Singapore` = `sg`)
   - API 선택 화면에서 `IoT Core` · `Authorization Token Management` 는 기본 체크 그대로 생성
3. 프로젝트 안 `Devices → Link Tuya App Account → Add App Account` → 뜨는 QR을 **스마트라이프/투야 앱**으로 스캔 (`마이 → 우측 상단 스캔`)
4. 챙길 값
   - `Overview` 탭: **Access ID**, **Access Secret**
   - `Devices → All Devices` 탭: **`자동 오픈` 의 Device ID**, **`Curtain Motor Battery Version 3` 의 Device ID**
   - (선택) `Devices → Link Tuya App Account` 목록의 **UID** — `/devices?all=1` 로 전체 기기 목록을 볼 때 사용

## 2. Cloudflare Worker 만들기

1. <https://dash.cloudflare.com/> 무료 계정 로그인 → 좌측 `Compute (Workers) → Workers & Pages → Create → Worker`
2. 이름 아무거나(예: `hl105-door`) → `Deploy`
3. `Edit code` 에서 기본 코드를 모두 지우고, 저장소의 **`tuya-worker.js` 내용을 그대로 붙여넣기** → `Deploy`
4. `Settings → Variables and Secrets → Add` 로 아래 환경 변수 등록

| 변수 이름 | 필수 | 설명 |
| --- | --- | --- |
| `TUYA_ACCESS_ID` | ✅ | 투야 Overview 의 Access ID |
| `TUYA_ACCESS_SECRET` | ✅ | 투야 Overview 의 Access Secret (**Secret** 타입 권장) |
| `TUYA_REGION` | | `us`(기본) · `eu` · `cn` · `in` · `sg` — 한국 Smart Life 는 보통 `us`, 안 되면 `eu`/`sg` |
| `DOOR1_DEVICE_ID` | ✅ | 거실문(자동문 1) 「자동 오픈」 Device ID |
| `DOOR2_DEVICE_ID` | ✅ | 현관문(자동문 2) 「Curtain Motor Battery Version 3」 Device ID |
| `TUYA_UID` | | `/devices?all=1` 기기 목록 조회용 (선택) |
| `RELAY_SECRET` | | 설정하면 모든 요청에 `Authorization: Bearer <값>` 필요 (권장·선택) |
| `ALLOWED_ORIGIN` | | 기본 `*` · `https://cccparksein6258-debug.github.io` 처럼 제한 가능 (쉼표로 여러 개) |
| `DOOR1_DP_CODE` / `DOOR2_DP_CODE` | | 자동 감지 대신 이 DP 코드로 강제 (예: `control`) |
| `DOOR1_DP_OPEN` / `_CLOSE` / `_STOP` | | 강제 코드에 보낼 값 직접 지정 (예: `open` · `true` · `100`) · **거실문(`wd_control`) 멈춤은 `DOOR1_DP_STOP=pause`** (`wd_control` enum 은 `open` / `close` / `pause`, `stop` 없음) |
| `DOOR1_INVERT` / `DOOR2_INVERT` | | `1` 이면 열기/닫기 값 반전 (percent 0↔100, switch true↔false) |
| `EXIT_BTN_DEVICE_ID` | | (v18.20·현관 환영음) 「메인 스위치」 4버튼 스위치 Device ID — 나갈 때 누르는 버튼 |
| `MOTION1_DEVICE_ID` | | (v18.20·현관 환영음) 「현관」 신발장 모션 센서 Device ID — 기본으로 조회하는 모션 1대 |
| `MOTION2_DEVICE_ID` | | (v18.20·선택) 「현관 2」 두 번째 모션 센서 Device ID — `WELCOME_USE_MOTION2=1` 일 때만 조회 |
| `WELCOME_USE_MOTION2` | | (v18.20·선택) `1` 이면 「현관 2」도 함께 조회 (기본 OFF = 메인 스위치+현관 1대만 조회해 호출 33% 절감) |
| `WELCOME_POLL_MS` | | (v18.20·선택) 액자가 `/welcome-status` 를 부르는 주기(ms) · 기본 `30000`(30초) · 빠른 테스트는 `3800` |

> 환경 변수를 바꾼 뒤에는 Worker 가 다시 뜨도록 한 번 `Deploy`(또는 저장) 해 주세요.

## 3. Worker 동작 확인

Worker 주소는 `https://hl105-door.<내 서브도메인>.workers.dev` 형태입니다. (보안 토큰을 설정했다면 아래 요청에 `-H "Authorization: Bearer <토큰>"` 추가)

```bash
# 1) 설정 상태 (비밀값은 true/false 로만 표시)
curl https://hl105-door.xxx.workers.dev/health

# 2) 두 자동문의 이름·온라인·DP 목록·현재 상태·자동 감지 결과
curl https://hl105-door.xxx.workers.dev/devices

# 3) (선택) 계정 전체 기기 목록 — TUYA_UID 가 있으면
curl "https://hl105-door.xxx.workers.dev/devices?all=1"

# 4) 실제 제어
curl -X POST https://hl105-door.xxx.workers.dev/door \
  -H "Content-Type: application/json" \
  -d '{"door":2,"action":"open"}'
```

`/door` 성공 응답 예:

```json
{"ok":true,"door":2,"action":"open","label":"자동문 2 열기","sent":[{"code":"control","value":"open"}],"how":"auto-control","tuya":{"success":true,"code":null,"msg":"","result":true}}
```

### DP 자동 감지 순서 (tuya-worker.js)

1. `control` (커튼 모터: enum `open` / `stop` / `close`) → `{"code":"control","value":"open"}`
2. `mach_operate` · `operate` · `open_close` · `door_control` · `trigger` · `command` 같은 제어 enum
3. `percent_control` (0~100) → 열기 `100` · 닫기 `0` (`DOORn_INVERT=1` 이면 반대)
4. `switch_1` / `switch` (Boolean) → 열기 `true` · 닫기 `false` (`INVERT=1` 이면 반대)
5. 그래도 안 맞으면 `DOORn_DP_CODE` + `DOORn_DP_OPEN/CLOSE/STOP` 으로 직접 지정

`/devices` 응답의 `doors.1.plan` / `doors.2.plan` 에서 실제로 어떤 DP·값이 나갈지 미리 확인할 수 있습니다.

## 4. HL105 액자 · 남는 폰에서 사용

1. **액자**: 홈에서 왼쪽으로 밀어 **달력 다음 4번 `🚪 자동문` 페이지** (또는 홈 메인 화면의 **`🚪 자동문` 버튼** · 전 등급 무료) → 페이지 오른쪽 위 **`⚙️ 연결 설정`**
2. 열린 설정 모달의 `⚙️ 연결 설정` → **Worker 주소** 에 `https://hl105-door.xxx.workers.dev` 입력 → (보안 토큰을 설정했다면) **보안 토큰** 도 입력 → **`연결 테스트`**
   - 입력값은 액자 브라우저 `localStorage` (`tuyaWorkerUrl`, `tuyaRelaySecret`)에만 저장됩니다.
3. **거실문 · 자동 오픈** `열기` / `멈춤` / `닫기`, **현관문 · 커튼 모터 V3** `열기` / `멈춤` / `닫기` (Worker 응답 JSON 의 `label` 은 지금도 `자동문 1/2 …` 그대로)
   - ⚠️ 거실문(`wd_control`)의 멈춤 값은 투야에서 **`pause`** 입니다. Worker 환경 변수에 **`DOOR1_DP_STOP` = `pause`** 를 넣어 주세요. (넣지 않으면 `stop` 이 나가 거실문 멈춤이 실패합니다) — Worker 코드는 다시 붙여넣지 않아도 됩니다.
4. **남는 폰**(`qr-relay.html`): `🎛 액자 제어` 바로 아래 **`🚪 자동문`** 카드의 버튼을 누르면 ntfy 릴레이로 액자에 전달되고, 액자가 Worker 로 제어합니다. (액자와 같은 비밀 방 코드만 있으면 됨)

## 5. 문제 해결

| 증상 | 확인 |
| --- | --- |
| `투야 토큰 발급 실패 [1004] sign invalid` | Access Secret 오타 · `TUYA_REGION` 이 프로젝트 Data Center 와 다름 (`us`↔`eu`↔`sg` 바꿔 보기) |
| `[1005] client id invalid` | `TUYA_ACCESS_ID` 확인 |
| `[1106] permission denied` | 프로젝트 API 에서 `IoT Core` / `Device Control` 권한 확인, `Devices → Link Tuya App Account` 로 스마트라이프 계정이 연결됐는지 확인 |
| `[2008] instruction not supported` | 그 기기의 DP 코드·값이 다름 → `/devices` 의 `functions` 확인 후 `DOORn_DP_CODE` / `DOORn_DP_OPEN` 등으로 지정 |
| `이 기기는 멈춤(stop)을 지원하지 않아요` | 그 기기의 제어 DP 에 `stop` 값이 없음 (멈춤 없이 열기/닫기만 가능) |
| 거실문만 `멈춤`이 실패 (`instruction not supported`) | `wd_control` 은 `stop` 대신 `pause` → Cloudflare 환경 변수 **`DOOR1_DP_STOP=pause`** 추가 후 Deploy |
| 액자에서 `⚠️ 설정 필요: Worker 주소를 입력해 주세요` | `⚙️ 연결 설정` 에 Worker 주소를 저장 |
| `보안 토큰(Bearer)이 필요하거나 일치하지 않아요` | `RELAY_SECRET` 과 액자 `보안 토큰` 값이 다름 |

## 6. 현관 환영음 센서 연동 (v18.20 · 선택)

현관 신발장 모션 센서(`현관`)와 나갈 때 누르는 버튼(`메인 스위치`)으로 액자가 `"어서 오세요!"` · `"안녕히 가세요!"` 인사말을 말하게 합니다.

> 💡 **권장: 투야 API 호출 0회인 ntfy 푸시(MacroDroid) 방식** — `MACRODROID_SETUP.md` 참고. 아래 투야 폴링은 기본 **OFF**(`frameWelcomeChime`)이고 켤 때만 씁니다.
> 🌙 **야간 휴면 22:00~08:00**: 폴링 0회·푸시도 무음 (테스트 버튼은 언제나 재생).

1. Cloudflare Worker `Settings → Variables and Secrets` 에 **`EXIT_BTN_DEVICE_ID`**(메인 스위치) · **`MOTION1_DEVICE_ID`**(현관 모션 센서)를 추가하고 `Deploy` (값은 투야 앱이 아니라 `iot.tuya.com → Devices → All Devices` 의 Device ID. 공개 저장소·문서에 적지 말 것)
2. 두 번째 모션 센서 `현관 2` 를 쓸 때만 **`MOTION2_DEVICE_ID`** + **`WELCOME_USE_MOTION2=1`** 을 추가합니다. **기본은 현관 1대 + 메인 스위치만 조회**합니다.
3. `GET /welcome-status` (RELAY_SECRET 인증) 가 `{ ok, workerVer, now, pollMs, configured, exitBtn:{ online, lastTs, lastCode, lastValue }, motion1:{ online, pir, lastTs, lastCode, lastValue, detectTs }, motion2 }` 를 돌려줍니다.
   - `lastTs` = 가장 최근 이벤트 시각(ms) · `detectTs` = 가장 최근 "감지"(pir/presence) 이벤트 시각(ms)
   - v2.0 `shadow/properties`(time 포함) 우선 → 안 되면 v1.0 `status` → `report-logs` → `logs` 순 폴백
   - `GET /debug?device=exit` · `?device=motion1` · `?device=motion2` 로 원시 응답(민감값 가림)을 볼 수 있습니다.
4. 액자 **4번 `🚪 자동문` 페이지 맨 아래 `🚪 현관 환영음` 카드**에서 토글을 켭니다(기본 OFF). 테스트 버튼 2개는 토글과 상관없이 즉시 재생됩니다.

> ⚠️ **투야 무료(Trial Edition) 한도 보호** — IoT Core Trial 은 월 API 호출이 약 **26,000회**뿐이고, 다 쓰면 다음 달까지 자동문 제어도 멈춥니다.
> 그래서 토글 기본값은 **OFF**, Worker 기본 폴링 주기(`pollMs`)는 **30초**(`WELCOME_POLL_MS` 기본 `30000`)입니다. 하루 24시간 켜 두면 30초 주기로 약 5,760회/일(2대 조회 기준)이라 한도가 빠듯하니, 평소에는 토글을 끄거나 `WELCOME_POLL_MS=60000` 이상으로 두고, 빠른 테스트 때만 `3800` 으로 잠깐 켜는 것을 권장합니다.
