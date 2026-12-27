# 📲 HL105 현관 환영음 — MacroDroid 푸시 연동 가이드 (v18.21)

남는 폰(**갤럭시 A31**)에 오는 **Smart Life(스마트라이프) 알림**을 **MacroDroid**가 받아 **ntfy**로 보내면, HL105 액자가 SSE로 **0.5초 만에** 받아 인사말을 말합니다.
**투야(Tuya) Cloud API 호출 0회 · 비용 0원**이라 무료 한도(월 26,000회)를 전혀 쓰지 않습니다.

```
현관 센서/메인 스위치 → Smart Life 앱 알림 → (갤럭시 A31) MacroDroid → ntfy(<방코드>) → HL105 액자 SSE → 🔊 어서 오세요 / 👋 안녕히 가세요
```

> ⚠️ `<방코드>`는 액자 선택창 → 📱 원격 QR 연동의 **비밀 방 코드**(`localStorage.frameQrRoomCode`, `hl105-…`)입니다.
> 액자 **4번 🚪 자동문 페이지 맨 아래 `🚪 현관 환영음` 카드**에 지금 쓰는 **ntfy URL과 JSON 본문 2개**가 있고, 옆의 **`복사`** 버튼으로 그대로 복사해 MacroDroid에 붙여넣으면 됩니다. (이 문서·저장소에는 방 코드를 적지 마세요.)

---

## 1. 갤럭시 A31 준비 (한 번만)

1. Play 스토어에서 **MacroDroid** 설치 → 첫 실행 시 **알림 접근 권한(Notification access)** 을 허용 (Smart Life 알림을 읽어야 함)
2. 설정 → 배터리 → **Smart Life · MacroDroid 를 배터리 최적화 예외(절전 제외)** 로 지정 (백그라운드에서 알림이 끊기지 않게)
3. Smart Life 앱에서 **현관 모션 센서**와 **메인 스위치** 알림이 실제로 오는지 확인 (알림 문구에 기기 이름이 들어 있는지 메모)

## 2. 매크로 1 — 들어올 때 (`현관` 모션 센서 → "어서 오세요")

1. MacroDroid → **Add Macro** → 이름: `HL105 현관 들어옴`
2. **Triggers(+)** → `Device Events` → `Notification` → `Received`
   - **Application**: `Smart Life` (스마트라이프)
   - **Text content (contains)**: 알림 문구에 맞게 (예: `현관`) — *현관 모션 센서 알림에만 들어가는 말*
   - (선택) `Not from`/제외 문구로 배터리 알림 등을 걸러도 됨
3. **Actions(+)** → `Web Interactions` → **`HTTP Request`** (또는 `Webhook`)
   - **Method**: `POST`
   - **URL**: `https://ntfy.envs.net/<방코드>`  ← 액자 카드의 `ntfy URL` 복사
   - **Content-Type / Body**: **text/plain** 으로, 본문에 아래 JSON 한 줄을 그대로 붙여넣기
     ```json
     {"cmd":"welcome_event","kind":"motion"}
     ```
   - (MacroDroid가 Body 의 Content-Type 을 따로 고를 수 없으면 `text/plain` 으로 두면 됩니다 — ntfy는 POST 본문을 그대로 메시지로 받습니다)
4. 저장 → Macro **ON**

## 3. 매크로 2 — 나갈 때 (`메인 스위치` → "안녕히 가세요" + 60초 외출 모드)

1. **Add Macro** → 이름: `HL105 나갈 때(메인 스위치)`
2. **Trigger**: `Notification Received` · Application `Smart Life` · Text contains `메인 스위치` (실제 알림 문구에 맞게)
3. **Action**: `HTTP Request`
   - **Method**: `POST`
   - **URL**: `https://ntfy.envs.net/<방코드>` (같은 URL)
   - **Body**:
     ```json
     {"cmd":"welcome_event","kind":"exit"}
     ```
4. 저장 → Macro **ON**

> `cid`·`ts`는 넣지 않아도 됩니다. 3개 ntfy 미러가 같은 메시지를 여러 번 받아도 액자가 **30초(나갈 때)·45초(들어올 때) 쿨다운**으로 한 번만 말하고, 복사 버튼을 여러 번 눌러도 같은 방식으로 막힙니다.
> 나갈 때 감지 후 **60초 외출 모드** 동안은 모션이 걸려도 **"어서 오세요"를 내보내지 않습니다**.
> ⏱️ v18.21부터 **"어서 오세요"(motion)는 감지 후 10초 뒤**에 나옵니다 (그동안 상태 줄: `어서 오세요 대기 중... (N초)`). 10초 안에 **메인 스위치(exit)** 가 들어오면 예약은 취소되고 **"안녕히 가세요"가 즉시** 나오며 60초 외출 모드가 켜집니다. **"안녕히 가세요"**와 카드의 테스트 버튼 2개는 지연 없이 즉시 재생됩니다.

## 4. 액자 확인

- **4번 🚪 자동문 페이지 → 🚪 현관 환영음 카드**
  - **📲 MacroDroid 푸시 연동** 토글 `ON` (기본 ON · `localStorage.frameWelcomePush`) — 투야 API 호출 0회라 항상 대기
  - `🚪 현관 환영음` 토글은 **기본 OFF** (투야 폴링은 유료 한도를 쓰기 때문에 켤 때만 동작)
  - 상태 줄: `대기 중` · `외출 모드 N초` · `센서 미설정` · `🌙 야간 휴면 (22:00~08:00)`
  - **테스트 버튼 2개(`🔊 어서 오세요` / `👋 안녕히 가세요`)** 는 토글·시간과 상관없이 누르면 바로 다음 변주가 나옵니다
- 빠른 확인 (같은 Wi-Fi의 PC·폰 브라우저에서):
  ```bash
  curl -d '{"cmd":"welcome_event","kind":"motion"}' https://ntfy.envs.net/<방코드>
  curl -d '{"cmd":"welcome_event","kind":"exit"}'   https://ntfy.envs.net/<방코드>
  ```
  → 액자 위에 🏠 / 👋 캡슐이 뜨고 인사말이 나오면 성공입니다. (22:00~08:00 에는 조용합니다)

## 5. 문제 해결

| 증상 | 확인 |
| --- | --- |
| 푸시를 보내도 반응 없음 | 액자 선택창 → 📱 원격 QR 연동이 **수신 ON** 인지(방 코드가 있는지) · 카드의 ntfy URL과 보낸 URL이 같은지 · 22:00~08:00 아닌지 |
| 반응이 있긴 한데 안 나옴 | 30초(나갈 때)/45초(들어올 때) 쿨다운 중이거나, 나간 직후 **60초 외출 모드** 안의 모션은 일부러 무음 |
| Smart Life 알림이 아예 안 옴 | 스마트라이프 앱 → 해당 기기 → 알림 설정 ON · 배터리 최적화 예외 |
| MacroDroid가 안 돌아감 | 알림 접근 권한, 배터리 최적화 예외, Macro가 ON 인지 확인 |
