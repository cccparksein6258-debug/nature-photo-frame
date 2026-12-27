/* =====================================================================
   🚪 HL105 v18.20 — 투야(Tuya / Smart Life) 자동문 + 현관 환영음 센서 중계 Cloudflare Worker
   ---------------------------------------------------------------------
   · 이 파일 하나를 Cloudflare Workers 대시보드 편집기에 그대로 붙여넣고 Deploy 하면 끝
     (npm 패키지 0개 · Web Crypto API 만 사용 · Cloudflare 무료 플랜에서 동작)
   · 비밀값(Access ID · Access Secret · Device ID · 보안 토큰)은 절대 이 파일에 적지 않는다.
     전부 Cloudflare Worker 의 Environment variables(환경 변수)에만 둔다.

   [환경 변수 (Cloudflare 대시보드 → Worker → Settings → Variables)]
     TUYA_ACCESS_ID      (필수) 투야 개발자 콘솔 Overview 의 Access ID
     TUYA_ACCESS_SECRET  (필수) 투야 개발자 콘솔 Overview 의 Access Secret  → Secret(암호화) 권장
     TUYA_REGION         (선택) us | eu | cn | in | sg  (기본 us)  · 한국(Smart Life)은 보통 us 또는 eu/sg
     DOOR1_DEVICE_ID     (필수) 자동문 1 「자동 오픈」 기기 ID
     DOOR2_DEVICE_ID     (필수) 자동문 2 「Curtain Motor Battery Version 3」 기기 ID
     TUYA_UID            (선택) /devices?all=1 로 기기 목록을 볼 때 쓰는 투야 앱 계정 UID
     RELAY_SECRET        (선택) 설정하면 모든 요청에 Authorization: Bearer <값> 이 필요해짐
     ALLOWED_ORIGIN      (선택) 허용 Origin (기본 * · 쉼표로 여러 개 · 예: https://cccparksein6258-debug.github.io)
     DOOR1_DP_CODE / DOOR2_DP_CODE       (선택) 자동 감지 대신 이 DP 코드로 강제 제어
     DOOR1_DP_OPEN / _CLOSE / _STOP      (선택) 위 코드에 보낼 값을 직접 지정 (예: open / true / 100)
     DOOR1_INVERT  / DOOR2_INVERT        (선택) 1 이면 열기·닫기 값 반전 (percent 0↔100, switch true↔false)
     DOOR1_USE_V2  / DOOR2_USE_V2        (선택) 1 이면 제어를 v2.0 씽 모델 속성 발행(POST /v2.0/cloud/thing/{id}/shadow/properties/issue)으로 보냄
     EXIT_BTN_DEVICE_ID  (선택·v18.20) 「메인 스위치」(4버튼 Zigbee 스위치 · 나갈 때 누르는 버튼) Device ID
     MOTION1_DEVICE_ID   (선택·v18.20) 「현관」(신발장 모션 센서 1) Device ID
     MOTION2_DEVICE_ID   (선택·v18.20) 「현관 2」(신발장 모션 센서 2) Device ID
     WELCOME_USE_MOTION2 (선택·v18.20) 1 이면 「현관 2」(MOTION2_DEVICE_ID)도 함께 조회 · 기본은 현관 모션 1대(현관)+메인 스위치만 조회
     WELCOME_POLL_MS     (선택·v18.20) 액자 폴링 권장 주기(ms) · 기본 30000 · 무료 한도 보호를 위해 3800 처럼 빠르게도 가능

   [주소]
     GET  /health   → 설정 상태 (비밀값은 절대 돌려주지 않음 · true/false 만)
     GET  /devices  → 두 자동문의 이름·온라인·DP(기능) 목록·현재 상태 · 자동 감지 결과 미리보기
     GET  /devices?all=1  (또는 &uid=...) → 계정의 전체 기기 목록 (TUYA_UID 필요)
     GET  /debug?door=1 → 진단(읽기 전용): 기기의 투야 원시 스펙·모델·shadow 속성·상태를 한 번에 조회 (local_key·product_id 등은 가림)
     GET  /debug?device=exit|motion1|motion2 → 현관 환영음 기기(메인 스위치·현관·현관 2) 진단 (door=1|2 유지)
     GET  /welcome-status → 현관 환영음 센서 상태(온라인·최근 이벤트 시각 lastTs·최근 DP 코드/값) · RELAY_SECRET 인증
     POST /door     → { "door": 1|2, "action": "open"|"close"|"stop" }

   [투야 Cloud OpenAPI v2.0 서명] (투야 공식 문서 예제로 검증한 방식)
     stringToSign = HTTPMethod + "\n" + SHA256(body)hex + "\n" + "" + "\n" + path(+?query)
     token 요청  : str = client_id + t + nonce + stringToSign
     일반 요청   : str = client_id + access_token + t + nonce + stringToSign
     sign = HMAC-SHA256(secret, str).toUpperCase()   (nonce 는 생략 = 빈 문자열)
   ===================================================================== */

const REGION_HOST = {
  us: 'https://openapi.tuyaus.com',
  eu: 'https://openapi.tuyaeu.com',
  cn: 'https://openapi.tuyacn.com',
  in: 'https://openapi.tuyain.com',
  sg: 'https://openapi-sg.iotbing.com'
};

const WORKER_VER = 'v18.20';
const SPEC_TTL_MS = 5 * 60 * 1000;      /* 기기 기능(DP) 목록 캐시 5분 */
const TOKEN_SAFETY_MS = 120 * 1000;      /* 토큰 만료 2분 전에 미리 갱신 */

const encoder = new TextEncoder();

/* 메모리 캐시 (Worker 인스턴스가 살아 있는 동안만 · 재시작되면 다시 받음) */
let tokenCache = { key: '', token: '', exp: 0 };
let specCache = {};

/* ---------------- 공통 유틸 ---------------- */
function toHex(buf) {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(text == null ? '' : String(text)));
  return toHex(buf);
}

async function hmacSha256Upper(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(String(message)));
  return toHex(sig).toUpperCase();
}

function str(v) { return (v == null ? '' : String(v)).trim(); }

function regionName(env) {
  const r = str(env.TUYA_REGION).toLowerCase();
  return REGION_HOST[r] ? r : 'us';
}

function regionHost(env) {
  return REGION_HOST[regionName(env)];
}

function sortedQuery(query) {
  if (!query) return '';
  const keys = Object.keys(query).filter(function (k) { return query[k] !== undefined && query[k] !== null && query[k] !== ''; });
  keys.sort();
  const parts = [];
  for (let i = 0; i < keys.length; i++) {
    parts.push(encodeURIComponent(keys[i]) + '=' + encodeURIComponent(String(query[keys[i]])));
  }
  return parts.join('&');
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---------------- 보안 토큰 비교 (길이·내용 차이를 최대한 숨기는 단순 비교) ---------------- */
function safeEqual(a, b) {
  const sa = String(a || ''), sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= (sa.charCodeAt(i) ^ sb.charCodeAt(i));
  return diff === 0;
}

/* ---------------- CORS ---------------- */
function corsHeaders(request, env) {
  const allow = str(env.ALLOWED_ORIGIN);
  let origin = '*';
  if (allow && allow !== '*') {
    const list = allow.split(',').map(function (s) { return s.trim(); }).filter(function (s) { return s; });
    const reqOrigin = request.headers.get('Origin') || '';
    if (list.indexOf(reqOrigin) >= 0) origin = reqOrigin;
    else origin = list[0] || '*';
  }
  const h = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400'
  };
  if (origin !== '*') h['Vary'] = 'Origin';
  return h;
}

function jsonResponse(obj, status, cors) {
  const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors || {});
  return new Response(JSON.stringify(obj), { status: status || 200, headers: headers });
}

/* ---------------- 투야 토큰 (캐시 + 만료 2분 전 선갱신) ---------------- */
async function getToken(env, force) {
  const host = regionHost(env);
  const cid = str(env.TUYA_ACCESS_ID);
  const secret = str(env.TUYA_ACCESS_SECRET);
  const cacheKey = host + '|' + cid;
  if (!force && tokenCache.key === cacheKey && tokenCache.token && Date.now() < tokenCache.exp) return tokenCache.token;

  const pathWithQuery = '/v1.0/token?grant_type=1';
  const t = String(Date.now());
  const contentHash = await sha256Hex('');
  const stringToSign = ['GET', contentHash, '', pathWithQuery].join('\n');
  const sign = await hmacSha256Upper(secret, cid + t + '' + stringToSign);

  let res;
  try {
    res = await fetch(host + pathWithQuery, {
      method: 'GET',
      headers: {
        'client_id': cid,
        't': t,
        'sign_method': 'HMAC-SHA256',
        'sign': sign
      }
    });
  } catch (e) {
    throw new Error('투야 서버에 연결하지 못했어요 (' + host + '): ' + (e && e.message ? e.message : e));
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e2) { json = null; }
  if (!json || json.success !== true || !json.result || !json.result.access_token) {
    const code = json && json.code != null ? json.code : res.status;
    const msg = json && json.msg ? json.msg : text.slice(0, 200);
    throw new Error('투야 토큰 발급 실패 (' + code + '): ' + msg + ' — TUYA_ACCESS_ID / TUYA_ACCESS_SECRET / TUYA_REGION 을 확인해 주세요');
  }
  const expireSec = Number(json.result.expire_time) || 7200;
  tokenCache = {
    key: cacheKey,
    token: json.result.access_token,
    exp: Date.now() + Math.max(60, expireSec - TOKEN_SAFETY_MS / 1000) * 1000
  };
  return tokenCache.token;
}

/* ---------------- 투야 일반 API 호출 (v2.0 서명 · 토큰 만료 시 1회 재시도) ---------------- */
async function tuyaCall(env, method, path, query, bodyObj, retried) {
  const host = regionHost(env);
  const cid = str(env.TUYA_ACCESS_ID);
  const secret = str(env.TUYA_ACCESS_SECRET);
  const qs = sortedQuery(query);
  const signUrl = path + (qs ? ('?' + qs) : '');
  const bodyStr = bodyObj == null ? '' : JSON.stringify(bodyObj);
  const token = await getToken(env, false);
  const t = String(Date.now());
  const contentHash = await sha256Hex(bodyStr);
  const stringToSign = [method, contentHash, '', signUrl].join('\n');
  const sign = await hmacSha256Upper(secret, cid + token + t + '' + stringToSign);

  const headers = {
    'client_id': cid,
    'access_token': token,
    't': t,
    'sign_method': 'HMAC-SHA256',
    'sign': sign
  };
  if (bodyStr) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(host + signUrl, { method: method, headers: headers, body: bodyStr ? bodyStr : undefined });
  } catch (e) {
    return { success: false, code: 'NETWORK', msg: '투야 서버 연결 실패: ' + (e && e.message ? e.message : e) };
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e2) { json = null; }
  if (!json) return { success: false, code: res.status, msg: '투야 응답 해석 실패: ' + text.slice(0, 200) };

  const jmsg = String(json.msg || '');
  const tokenBad = (json.success !== true) && (json.code === 1010 || json.code === 1011 || /token/i.test(jmsg));
  if (tokenBad && !retried) {
    tokenCache = { key: '', token: '', exp: 0 };
    try { await getToken(env, true); } catch (eT) { return { success: false, code: 'TOKEN', msg: eT.message || String(eT) }; }
    return tuyaCall(env, method, path, query, bodyObj, true);
  }
  return json;
}

function tuyaErrText(j) {
  if (!j) return '알 수 없는 오류';
  const code = j.code != null ? j.code : '';
  const msg = j.msg ? String(j.msg) : '';
  return (code !== '' ? ('[' + code + '] ') : '') + (msg || '투야 오류');
}

/* ---------------- 기기 기능(DP) 읽기 · 5분 캐시 ---------------- */
function parseMaybeJson(v) {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { const o = JSON.parse(String(v)); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
}

function normalizeFunctions(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (let i = 0; i < list.length; i++) {
    const f = list[i] || {};
    const code = str(f.code);
    if (!code) continue;
    out.push({
      code: code,
      type: str(f.type) || 'String',
      name: str(f.name || f.desc),
      values: parseMaybeJson(f.values)
    });
  }
  return out;
}

async function getFunctions(env, deviceId, force) {
  const key = regionHost(env) + '|' + deviceId;
  const hit = specCache[key];
  if (!force && hit && Date.now() < hit.exp) return hit;

  const encId = encodeURIComponent(deviceId);
  let j = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId + '/specifications');
  let funcs = null, category = '';
  if (j && j.success === true && j.result) {
    funcs = normalizeFunctions(j.result.functions);
    category = str(j.result.category);
  }
  if (!funcs || !funcs.length) {
    /* specifications 가 막혀 있으면 functions 로 한 번 더 시도 */
    const j2 = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId + '/functions');
    if (j2 && j2.success === true && j2.result) {
      funcs = normalizeFunctions(j2.result.functions);
      category = category || str(j2.result.category);
    } else if (!j || j.success !== true) {
      return { ok: false, error: '기기 기능(DP) 조회 실패: ' + tuyaErrText(j), functions: [], category: '' };
    }
  }
  const entry = { ok: true, exp: Date.now() + SPEC_TTL_MS, functions: funcs || [], category: category };
  specCache[key] = entry;
  return entry;
}

/* ---------------- DP 자동 판별 도우미 ---------------- */
function isInverted(env, door) {
  const v = str(env['DOOR' + door + '_INVERT']).toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

/* DOORn_USE_V2=1 이면 v2.0 씽 모델 속성 발행으로 제어 */
function isUseV2(env, door) {
  const v = str(env['DOOR' + door + '_USE_V2']).toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

/* Enum range 에서 action(open/close/stop) 에 맞는 원래 값 찾기 (대소문자 무시 · stop↔pause) */
function matchEnumValue(values, action) {
  const range = (values && Array.isArray(values.range)) ? values.range : [];
  const want = String(action).toLowerCase();
  const alts = [want];
  if (want === 'stop') alts.push('pause');
  if (want === 'open') alts.push('on');
  if (want === 'close') alts.push('off');
  for (let a = 0; a < alts.length; a++) {
    for (let i = 0; i < range.length; i++) {
      if (String(range[i]).toLowerCase() === alts[a]) return range[i];
    }
  }
  return undefined;
}

/* 타입에 맞춰 action 값을 만들어 준다 · 지원 안 하면 undefined */
function valueForAction(fn, action, invert) {
  const type = String(fn.type || '').toLowerCase();
  const values = fn.values || {};
  if (type === 'enum') return matchEnumValue(values, action);
  if (type === 'boolean') {
    if (action === 'open') return invert ? false : true;
    if (action === 'close') return invert ? true : false;
    return undefined;
  }
  if (type === 'integer' || type === 'value') {
    /* percent_control 같은 0~100 슬라이더 */
    const max = (values.max != null ? Number(values.max) : 100);
    const min = (values.min != null ? Number(values.min) : 0);
    if (action === 'open') return invert ? min : max;
    if (action === 'close') return invert ? max : min;
    return undefined;
  }
  return undefined;
}

/* 환경 변수로 직접 지정한 값(문자열)을 DP 타입에 맞게 변환 */
function coerceOverrideValue(raw, fn) {
  const s = str(raw);
  if (fn) {
    const type = String(fn.type || '').toLowerCase();
    if (type === 'boolean') return s.toLowerCase() === 'true' || s === '1' || s.toLowerCase() === 'on';
    if (type === 'integer' || type === 'value') { const n = Number(s); return isFinite(n) ? n : s; }
  }
  if (s.toLowerCase() === 'true') return true;
  if (s.toLowerCase() === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/*
   투야 기기 기능 목록에서 이 action(open/close/stop)을 보낼 DP 를 고른다.
   순서:
     0) DOORn_DP_CODE 강제 지정 (DOORn_DP_OPEN/CLOSE/STOP 로 값 직접 지정 가능)
     1) control  (커튼 모터 V3 등: enum open/stop/close)
     2) mach_operate · operate · open_close · door_control · trigger · command 같은 제어 enum
     3) percent_control (0~100 슬라이더)
     4) switch_1 / switch (Boolean · 핑거봇/릴레이 트리거)
*/
function resolveCommand(env, door, action, functions) {
  const byCode = {};
  for (let i = 0; i < functions.length; i++) byCode[functions[i].code] = functions[i];
  const invert = isInverted(env, door);

  /* 0) 강제 지정 DP */
  const ovCode = str(env['DOOR' + door + '_DP_CODE']);
  if (ovCode) {
    const ovRaw = str(env['DOOR' + door + '_DP_' + action.toUpperCase()]);
    const fn = byCode[ovCode] || null;
    if (ovRaw) {
      return { ok: true, command: { code: ovCode, value: coerceOverrideValue(ovRaw, fn) }, dp: ovCode, how: 'override-value' };
    }
    if (fn) {
      const v = valueForAction(fn, action, invert);
      if (v !== undefined) return { ok: true, command: { code: ovCode, value: v }, dp: ovCode, how: 'override-code' };
    }
    if (action === 'open' || action === 'close' || action === 'stop') {
      /* 타입을 모르면 투야가 이해하는 기본 문자열(소문자)로 시도 */
      return { ok: true, command: { code: ovCode, value: action }, dp: ovCode, how: 'override-code-raw' };
    }
  }

  /* 1~2) 제어용 enum/boolean/integer 코드 우선순위 */
  const priority = ['control', 'mach_operate', 'operate', 'open_close', 'door_control', 'trigger', 'command'];
  let sawControlLike = false;
  for (let p = 0; p < priority.length; p++) {
    const fn = byCode[priority[p]];
    if (!fn) continue;
    const v = valueForAction(fn, action, invert);
    if (v !== undefined) return { ok: true, command: { code: fn.code, value: v }, dp: fn.code, how: 'auto-' + fn.code };
    if (priority[p] === 'control') sawControlLike = true;
  }

  /* 3) percent_control */
  const pct = byCode['percent_control'];
  if (pct && action !== 'stop') {
    const v = valueForAction(pct, action, invert);
    if (v !== undefined) return { ok: true, command: { code: 'percent_control', value: v }, dp: 'percent_control', how: 'auto-percent_control' };
  }

  /* 4) switch_1 / switch */
  const switches = ['switch_1', 'switch'];
  for (let s = 0; s < switches.length; s++) {
    const fn = byCode[switches[s]];
    if (!fn) continue;
    const v = valueForAction(fn, action, invert);
    if (v !== undefined) return { ok: true, command: { code: fn.code, value: v }, dp: fn.code, how: 'auto-' + fn.code };
  }

  /* 어떤 enum 이라도 open/close 를 모두 지원하면 마지막으로 한 번 더 찾아본다 */
  for (let k = 0; k < functions.length; k++) {
    const fn = functions[k];
    if (String(fn.type || '').toLowerCase() !== 'enum') continue;
    const v = valueForAction(fn, action, invert);
    if (v !== undefined) return { ok: true, command: { code: fn.code, value: v }, dp: fn.code, how: 'auto-any-enum' };
  }

  const avail = functions.map(function (f) { return f.code + '(' + f.type + ')'; }).join(', ') || '없음';
  if (action === 'stop') {
    return { ok: false, error: '이 기기는 멈춤(stop)을 지원하지 않아요. 지원 DP: ' + avail + (sawControlLike ? '' : '') };
  }
  return { ok: false, error: '이 기기에 맞는 제어 DP 를 찾지 못했어요. 지원 DP: ' + avail + ' — Cloudflare 환경 변수 DOOR' + door + '_DP_CODE 로 직접 지정할 수 있어요' };
}

/* 미리보기: 각 action 이 어떤 DP·값으로 나가는지 */
function previewPlan(env, door, functions) {
  const out = {};
  const actions = ['open', 'close', 'stop'];
  for (let i = 0; i < actions.length; i++) {
    const r = resolveCommand(env, door, actions[i], functions);
    out[actions[i]] = r.ok ? { code: r.command.code, value: r.command.value, how: r.how } : { error: r.error };
  }
  return out;
}

/* ---------------- 현관 환영음 센서 (/welcome-status · v18.20) ----------------
   · 메인 스위치(나갈 때 버튼) · 현관(신발장 모션 1) · 현관 2(신발장 모션 2)
   · EXIT_BTN_DEVICE_ID / MOTION1_DEVICE_ID / MOTION2_DEVICE_ID 가 설정된 기기만 조회 (없으면 configured:false)
   · v2.0 shadow properties(time, ms) 우선 → 실패·빈 값이면 v1.0 status → report-logs → logs 순 안전 폴백
   · WELCOME_POLL_MS(기본 30000) 를 pollMs 로 돌려줘 액자가 그 주기로 폴링한다 (투야 무료 Trial 월 26,000회 한도 보호)
   · 온라인 여부는 60초 캐시 · 같은 요청 2초 이내 중복은 캐시로 합쳐 투야 호출을 아낀다
*/
const WELCOME_DEF_POLL_MS = 30000;
const WELCOME_LOG_WINDOW_MS = 10 * 60 * 1000;
const WELCOME_ONLINE_TTL = 60 * 1000;
let onlineCache = {};
let welcomeCache = { key: '', exp: 0, body: null };

function welcomePollMs(env) {
  const n = Number(str(env.WELCOME_POLL_MS));
  if (isFinite(n) && n >= 1000) return Math.min(3600000, Math.round(n));
  return WELCOME_DEF_POLL_MS;
}

function isUseMotion2(env) {
  const v = str(env.WELCOME_USE_MOTION2).toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

function welcomeTargets(env) {
  /* 현관 모션은 기본 1대(현관)만 조회 — WELCOME_USE_MOTION2=1 이고 MOTION2_DEVICE_ID 가 있을 때만 현관 2 도 조회 (호출 33% 절감) */
  const m2 = !!str(env.MOTION2_DEVICE_ID) && isUseMotion2(env);
  return [
    { key: 'exitBtn', envKey: 'EXIT_BTN_DEVICE_ID', name: '메인 스위치', kind: 'exit', id: str(env.EXIT_BTN_DEVICE_ID), enabled: true },
    { key: 'motion1', envKey: 'MOTION1_DEVICE_ID', name: '현관', kind: 'motion', id: str(env.MOTION1_DEVICE_ID), enabled: true },
    { key: 'motion2', envKey: 'MOTION2_DEVICE_ID', name: '현관 2', kind: 'motion', id: m2 ? str(env.MOTION2_DEVICE_ID) : '', enabled: m2 }
  ];
}

function welcomeTargetByKey(env, key) {
  const list = welcomeTargets(env);
  for (let i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
  return null;
}

/* 초(10자리)로 와도 ms(13자리)로 맞춰 준다 */
function normTs(v) {
  let n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  if (n < 1e11) n = n * 1000;
  return Math.round(n);
}

function isPirCode(code) {
  const c = String(code || '').toLowerCase();
  if (!c) return false;
  if (c === 'pir' || c === 'pir_state' || c === 'presence' || c === 'presence_state' || c === 'motion' || c === 'motion_state' || c === 'human_detect' || c === 'people_state' || c === 'occupancy') return true;
  return /(^|_)(pir|presence|motion|human|occupancy)(_|$)/.test(c);
}

function isButtonCode(code) {
  const c = String(code || '').toLowerCase();
  if (!c) return false;
  return /^(switch(_\d+)?|button(_\d+)?|click(_\d+)?|scene(_\d+)?|key(_\d+)?|knob(_\d+)?|press(_\d+)?|gang(_\d+)?|event(_\d+)?)$/.test(c);
}

/* "감지/눌림" 을 뜻하는 값인지 (pir · presence · true · on · single …) */
function valActive(v) {
  if (v === true || v === 1) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'on' || s === 'open' || s === 'pir' || s === 'presence' || s === 'detected' || s === 'human' || s === 'motion' || s === 'occupied' || s === 'press' || s === 'click' || s === 'single' || s === 'double' || s === 'long' || s === 'yes';
}

/* "없음/해제" 를 뜻하는 값인지 (none · false · off · clear …) */
function valInactive(v) {
  if (v === false || v === 0) return true;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'false' || s === '0' || s === 'off' || s === 'none' || s === 'clear' || s === 'no' || s === 'idle' || s === 'normal' || s === 'closed' || s === '';
}

function valBool(v) {
  if (valActive(v)) return true;
  if (valInactive(v)) return false;
  return null;
}

/* 온라인 여부 — /v1.0/devices/{id} 결과를 60초 캐시 (매 폴링마다 부르지 않음) */
async function readWelcomeOnline(env, id) {
  const ck = regionHost(env) + '|' + id;
  const hit = onlineCache[ck];
  const now = Date.now();
  if (hit && now < hit.exp) return hit.online;
  const detail = await tuyaCall(env, 'GET', '/v1.0/devices/' + encodeURIComponent(id));
  if (detail && detail.success === true && detail.result) {
    const d = detail.result;
    const on = (d.online === true || d.online === 'true' || d.is_online === true || d.isOnline === true);
    onlineCache[ck] = { exp: now + WELCOME_ONLINE_TTL, online: on };
    return on;
  }
  return null;
}

async function readWelcomeDevice(env, id, kind, now) {
  const encId = encodeURIComponent(id);
  const events = [];
  const cur = {};
  const src = {};

  function pushEv(code, value, ts, from) {
    const t = normTs(ts);
    if (!t || !code) return;
    events.push({ code: String(code), value: value, ts: t, from: from });
  }
  function isRel(code) { return kind === 'motion' ? isPirCode(code) : isButtonCode(code); }
  function relOnly(list) { return list.filter(function (e) { return isRel(e.code); }); }
  function maxTs(list) { let m = 0; for (let i = 0; i < list.length; i++) if (list[i].ts > m) m = list[i].ts; return m; }

  const onlineP = readWelcomeOnline(env, id);

  /* 1) v2.0 shadow properties — DP 별 마지막 보고 시각(time, ms) 포함 */
  const sh = await tuyaCall(env, 'GET', '/v2.0/cloud/thing/' + encId + '/shadow/properties');
  if (sh && sh.success === true && sh.result && Array.isArray(sh.result.properties)) {
    src.shadow = true;
    const ps = sh.result.properties;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i] || {};
      if (!p.code) continue;
      pushEv(p.code, p.value, p.time, 'shadow');
      if (p.value !== undefined) cur[String(p.code)] = { value: p.value, ts: normTs(p.time) };
    }
  } else {
    src.shadowError = tuyaErrText(sh);
  }

  /* 2) v1.0 status — 시각은 없지만 현재 값을 확보 (shadow 실패·빈 값일 때) */
  if (!src.shadow) {
    const st = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId + '/status');
    if (st && st.success === true && Array.isArray(st.result)) {
      src.status = true;
      for (let i = 0; i < st.result.length; i++) {
        const s = st.result[i] || {};
        if (s.code && s.value !== undefined && !cur[String(s.code)]) cur[String(s.code)] = { value: s.value, ts: 0 };
      }
    } else {
      src.statusError = tuyaErrText(st);
    }
  }

  /* 3) report-logs — 실제 감지·눌림 시각(event_time) 보강
        · shadow 실패 / 관련 DP 없음 → 필수
        · 최근 5분 안에 관련 DP 변화가 있었으면 실제 "감지" 이벤트 시각을 정확히 잡기 위해 조회 */
  let rel = relOnly(events);
  const haveRelCur = Object.keys(cur).some(isRel);
  let needLogs = false;
  if (!src.shadow || !rel.length) needLogs = true;
  else if (now - maxTs(rel) < 5 * 60 * 1000) needLogs = true;
  if (needLogs) {
    const rl = await tuyaCall(env, 'GET', '/v1.0/iot-03/devices/' + encId + '/report-logs', {
      start_time: now - WELCOME_LOG_WINDOW_MS, end_time: now + 1000, size: 20
    });
    const logs = (rl && rl.success === true && rl.result) ? (rl.result.logs || rl.result.list || []) : null;
    if (logs) {
      src.reportLogs = true;
      for (let i = 0; i < logs.length; i++) {
        const l = logs[i] || {};
        pushEv(l.code, l.value, l.event_time, 'report-logs');
        if (l.code && l.value !== undefined && !cur[String(l.code)]) cur[String(l.code)] = { value: l.value, ts: 0 };
      }
    } else {
      src.reportLogsError = tuyaErrText(rl);
      /* 4) 이벤트 로그(logs) — report-logs 자체가 막혔을 때만 마지막 폴백 (데이터 보고 event_types=7 포함) */
      const lg = await tuyaCall(env, 'GET', '/v1.0/iot-03/devices/' + encId + '/logs', {
        event_types: '7,1,2,3,4,8,9', start_time: now - WELCOME_LOG_WINDOW_MS, end_time: now + 1000, size: 20
      });
      const lgs = (lg && lg.success === true && lg.result) ? (lg.result.logs || lg.result.list || []) : null;
      if (lgs) {
        src.eventLogs = true;
        for (let i = 0; i < lgs.length; i++) {
          const l = lgs[i] || {};
          if (l.code) pushEv(l.code, l.value, l.event_time, 'event-logs');
        }
      } else {
        src.eventLogsError = tuyaErrText(lg);
      }
    }
  }

  rel = relOnly(events);
  if (!rel.length) rel = events.slice();   /* 관련 코드 이름이 다르면 전체 이벤트로 대체 */
  rel.sort(function (a, b) { return b.ts - a.ts; });
  const lastEv = rel.length ? rel[0] : null;
  const lastTs = lastEv ? lastEv.ts : 0;
  let detectEv = null;
  for (let i = 0; i < rel.length; i++) {
    if (valActive(rel[i].value)) { detectEv = rel[i]; break; }
  }
  const online = await onlineP;
  const ok = !!(src.shadow || src.status || src.reportLogs || src.eventLogs || lastEv);
  const sourceList = ['shadow', 'status', 'reportLogs', 'eventLogs'].filter(function (k) { return !!src[k]; });

  const out = {
    ok: ok,
    configured: true,
    online: (online === null ? null : !!online),
    lastTs: lastTs,
    lastCode: lastEv ? lastEv.code : '',
    lastValue: lastEv ? lastEv.value : null,
    lastFrom: lastEv ? lastEv.from : '',
    active: lastEv ? valActive(lastEv.value) : false,
    detectTs: detectEv ? detectEv.ts : (kind === 'exit' ? lastTs : 0),
    detectCode: detectEv ? detectEv.code : (kind === 'exit' && lastEv ? lastEv.code : ''),
    sources: sourceList
  };

  if (kind === 'motion') {
    /* 현재 pir 상태 — 시각이 가장 최근인 pir 계열 값 (shadow 우선, 없으면 이벤트 값) */
    let pir = null, best = -1;
    const codes = Object.keys(cur);
    for (let i = 0; i < codes.length; i++) {
      if (!isPirCode(codes[i])) continue;
      const t = cur[codes[i]].ts || 0;
      if (t >= best) { best = t; pir = valBool(cur[codes[i]].value); }
    }
    if (pir === null && lastEv && isPirCode(lastEv.code)) pir = valBool(lastEv.value);
    out.pir = pir;
    /* 관련 코드가 현재 값에 전혀 없으면 상태 미상 */
    if (!haveRelCur && !pir && !lastEv) out.pir = null;
  } else {
    out.pressTs = detectEv ? detectEv.ts : lastTs;
  }

  if (!ok) {
    out.error = src.shadowError || src.statusError || src.reportLogsError || src.eventLogsError || '기기 상태를 읽지 못했어요';
  } else if (src.shadowError || src.reportLogsError || src.eventLogsError) {
    out.warn = [src.shadowError, src.reportLogsError, src.eventLogsError].filter(function (s) { return !!s; }).join(' / ');
  }
  return out;
}

async function buildWelcomeStatus(env, now) {
  const pollMs = welcomePollMs(env);
  const targets = welcomeTargets(env);
  let any = false;
  for (let i = 0; i < targets.length; i++) if (targets[i].enabled && targets[i].id) any = true;
  const base = { ok: true, workerVer: WORKER_VER, now: now, pollMs: pollMs };
  if (!any) { base.configured = false; return base; }
  if (!str(env.TUYA_ACCESS_ID) || !str(env.TUYA_ACCESS_SECRET)) {
    return { ok: false, workerVer: WORKER_VER, now: now, pollMs: pollMs, configured: true, error: '투야 Access ID / Access Secret 이 Cloudflare 환경 변수에 설정되지 않았어요' };
  }
  base.configured = true;
  const results = await Promise.all(targets.map(function (t) {
    if (!t.enabled) return Promise.resolve({ ok: false, configured: false, enabled: false, note: t.key === 'motion2' ? '현관 모션은 1대만 사용해요 (MOTION2_DEVICE_ID + WELCOME_USE_MOTION2=1 일 때만 조회)' : (t.envKey + ' 환경 변수가 설정되지 않았어요') });
    if (!t.id) return Promise.resolve({ ok: false, configured: false, error: t.envKey + ' 환경 변수가 설정되지 않았어요' });
    return readWelcomeDevice(env, t.id, t.kind, now).catch(function (e) {
      return { ok: false, configured: true, error: (e && e.message ? e.message : String(e)) };
    });
  }));
  base.exitBtn = results[0];
  base.motion1 = results[1];
  base.motion2 = results[2];
  base.queryCount = (targets[0].enabled && targets[0].id ? 1 : 0) + (targets[1].enabled && targets[1].id ? 1 : 0) + (targets[2].enabled && targets[2].id ? 1 : 0);
  return base;
}

async function handleWelcomeStatus(request, env, cors) {
  const pollMs = welcomePollMs(env);
  const ck = regionName(env) + '|' + str(env.EXIT_BTN_DEVICE_ID) + '|' + str(env.MOTION1_DEVICE_ID) + '|' + (isUseMotion2(env) ? str(env.MOTION2_DEVICE_ID) : '') + '|' + pollMs;
  const now = Date.now();
  if (welcomeCache.key === ck && welcomeCache.body && now < welcomeCache.exp) {
    return jsonResponse(welcomeCache.body, 200, cors);
  }
  const body = await buildWelcomeStatus(env, now);
  if (body && body.ok) {
    welcomeCache = { key: ck, exp: now + Math.min(2000, Math.max(0, pollMs - 200)), body: body };
  }
  return jsonResponse(body, body && body.ok ? 200 : 500, cors);
}

/* ---------------- /health ---------------- */
function handleHealth(request, env, cors) {
  return jsonResponse({
    ok: true,
    service: 'hl105-tuya-door',
    version: WORKER_VER,
    region: regionName(env),
    host: regionHost(env),
    configured: {
      accessId: !!str(env.TUYA_ACCESS_ID),
      secret: !!str(env.TUYA_ACCESS_SECRET),
      door1: !!str(env.DOOR1_DEVICE_ID),
      door2: !!str(env.DOOR2_DEVICE_ID),
      relaySecret: !!str(env.RELAY_SECRET),
      uid: !!str(env.TUYA_UID),
      door1DpOverride: !!str(env.DOOR1_DP_CODE),
      door2DpOverride: !!str(env.DOOR2_DP_CODE),
      door1UseV2: isUseV2(env, 1),
      door2UseV2: isUseV2(env, 2),
      exitBtn: !!str(env.EXIT_BTN_DEVICE_ID),
      motion1: !!str(env.MOTION1_DEVICE_ID),
      motion2: !!str(env.MOTION2_DEVICE_ID) && isUseMotion2(env),
      motion2EnvSet: !!str(env.MOTION2_DEVICE_ID),
      welcomeUseMotion2: isUseMotion2(env),
      welcomePollMs: welcomePollMs(env)
    }
  }, 200, cors);
}

/* ---------------- /devices ---------------- */
async function readDoorInfo(env, door) {
  const id = str(env['DOOR' + door + '_DEVICE_ID']);
  if (!id) return { configured: false };
  const encId = encodeURIComponent(id);

  const detail = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId);
  const info = { configured: true, door: door, deviceId: id, expectedName: door === 1 ? '자동 오픈' : 'Curtain Motor Battery Version 3', useV2: isUseV2(env, door) };
  if (detail && detail.success === true && detail.result) {
    const d = detail.result;
    info.name = str(d.name || d.custom_name || d.customName);
    info.category = str(d.category);
    info.productName = str(d.product_name || d.productName);
    info.online = (d.online === true || d.online === 'true' || d.is_online === true || d.isOnline === true);
    info.onlineRaw = d.online != null ? d.online : (d.is_online != null ? d.is_online : d.isOnline);
  } else {
    info.detailError = tuyaErrText(detail);
  }

  const fns = await getFunctions(env, id);
  if (fns.ok) {
    info.category = info.category || fns.category;
    info.functions = fns.functions.map(function (f) {
      const o = { code: f.code, type: f.type };
      if (f.name) o.name = f.name;
      if (f.values && Object.keys(f.values).length) o.values = f.values;
      return o;
    });
    info.plan = previewPlan(env, door, fns.functions);
  } else {
    info.functionsError = fns.error;
  }

  const st = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId + '/status');
  if (st && st.success === true && Array.isArray(st.result)) {
    info.status = st.result.map(function (s) { return { code: str(s.code), value: s.value }; });
  } else {
    info.statusError = tuyaErrText(st);
  }
  return info;
}

async function handleDevices(request, env, url, cors) {
  const out = { ok: true, region: regionName(env), doors: {} };
  const d1 = await readDoorInfo(env, 1);
  const d2 = await readDoorInfo(env, 2);
  out.doors['1'] = d1;
  out.doors['2'] = d2;

  const wantAll = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
  if (wantAll) {
    const uid = str(url.searchParams.get('uid')) || str(env.TUYA_UID);
    if (uid) {
      const list = await tuyaCall(env, 'GET', '/v1.0/users/' + encodeURIComponent(uid) + '/devices', { page_no: 1, page_size: 50 });
      if (list && list.success === true && Array.isArray(list.result)) {
        out.all = list.result.map(function (d) {
          return {
            id: str(d.id),
            name: str(d.name),
            category: str(d.category),
            productName: str(d.product_name || d.productName),
            online: (d.online === true || d.online === 'true'),
            status: Array.isArray(d.status) ? d.status.map(function (s) { return { code: str(s.code), value: s.value }; }) : []
          };
        });
        out.allSource = 'users/' + uid;
      } else {
        out.allError = '기기 목록 조회 실패: ' + tuyaErrText(list) + ' — TUYA_UID 가 이 프로젝트에 연결된 투야 앱 계정 UID 인지 확인해 주세요';
      }
    } else {
      /* UID 없이도 프로젝트에 연결된 기기 목록(v2.0)을 한 번 시도 */
      const list2 = await tuyaCall(env, 'GET', '/v2.0/cloud/thing/device', { page_size: 20 });
      if (list2 && list2.success === true && Array.isArray(list2.result)) {
        out.all = list2.result.map(function (d) {
          return {
            id: str(d.id),
            name: str(d.name || d.customName),
            category: str(d.category),
            productName: str(d.productName),
            online: (d.isOnline === true || d.isOnline === 'true')
          };
        });
        out.allSource = 'project devices';
        out.allNote = 'TUYA_UID 를 설정하면 그 앱 계정의 전체 기기(상태 포함)를 볼 수 있어요';
      } else {
        out.allError = '기기 목록 조회 실패: ' + tuyaErrText(list2) + ' — TUYA_UID 환경 변수를 설정하거나 ?uid=<투야 UID> 로 다시 불러와 주세요';
      }
    }
  }
  return jsonResponse(out, 200, cors);
}

/* ---------------- /debug (읽기 전용 진단) ---------------- */
/*
   응답에서 절대 그대로 돌려주면 안 되는 키들 (local_key · product_id · uuid · mac · ip 등).
   키 이름을 영문 소문자+숫자만 남겨 비교한다 (local_key → localkey, product_id → productid).
*/
const REDACT_KEYS = {
  localkey: 1, productid: 1, productkey: 1, uuid: 1, virtualid: 1, mac: 1, macaddress: 1,
  ip: 1, lat: 1, lon: 1, latitude: 1, longitude: 1,
  secret: 1, password: 1, authkey: 1, resetkey: 1, accessid: 1, accesssecret: 1, token: 1, accesstoken: 1
};

function isRedactedKey(k) {
  const n = String(k == null ? '' : k).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!n) return false;
  if (REDACT_KEYS[n]) return true;
  return /(key|secret|token|password)$/.test(n);
}

function redactDeep(value) {
  if (Array.isArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) arr.push(redactDeep(value[i]));
    return arr;
  }
  if (value && typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = value[k];
      if (isRedactedKey(k)) out[k] = (v === null || v === undefined || v === '') ? v : '***REDACTED***';
      else out[k] = redactDeep(v);
    }
    return out;
  }
  return value;
}

/* 한 엔드포인트만 실패해도 전체 응답은 계속 진행 (오류를 결과 안에 담아 돌려줌) */
async function debugCall(env, path, query) {
  try {
    const j = await tuyaCall(env, 'GET', path, query || null);
    const o = {
      success: !!(j && j.success === true),
      code: j && j.code != null ? j.code : null,
      msg: j && j.msg ? String(j.msg) : ''
    };
    if (j && j.result !== undefined && j.result !== null) o.result = redactDeep(j.result);
    if (!o.success && !o.msg) o.msg = '투야 오류';
    return o;
  } catch (e) {
    return { success: false, code: 'EXCEPTION', msg: e && e.message ? e.message : String(e) };
  }
}

async function handleDebug(request, env, url, cors) {
  /* v18.20: ?device=exit|motion1|motion2 (현관 환영음 센서) 도 진단 — 기존 ?door=1|2 는 그대로 */
  const devKey = str(url.searchParams.get('device')).toLowerCase();
  const isWelcome = (devKey === 'exit' || devKey === 'motion1' || devKey === 'motion2');
  let door = 1;
  let deviceId = '';
  let targetInfo = null;
  if (isWelcome) {
    targetInfo = welcomeTargetByKey(env, devKey === 'exit' ? 'exitBtn' : devKey);
    if (devKey === 'motion2' && targetInfo && targetInfo.id && !isUseMotion2(env)) {
      return jsonResponse({ ok: false, device: devKey, error: '현관 2 는 기본 조회를 끄고 있어요 · WELCOME_USE_MOTION2=1 이면 다시 켜집니다' }, 400, cors);
    }
    deviceId = targetInfo ? targetInfo.id : '';
    if (!deviceId) {
      return jsonResponse({ ok: false, device: devKey, error: (targetInfo ? targetInfo.envKey : devKey) + ' 기기 ID 가 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
    }
  } else {
    door = str(url.searchParams.get('door')) === '2' ? 2 : 1;
    deviceId = str(env['DOOR' + door + '_DEVICE_ID']);
    if (!deviceId) {
      return jsonResponse({ ok: false, door: door, error: '자동문 ' + door + ' 기기 ID(DOOR' + door + '_DEVICE_ID)가 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
    }
  }
  if (!str(env.TUYA_ACCESS_ID) || !str(env.TUYA_ACCESS_SECRET)) {
    return jsonResponse({ ok: false, error: '투야 Access ID / Access Secret 이 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
  }
  const encId = encodeURIComponent(deviceId);
  const out = {
    ok: true,
    debug: true,
    version: WORKER_VER,
    region: regionName(env),
    note: '진단용 읽기 전용 조회예요. local_key · product_id · uuid · mac 등 민감값은 ***REDACTED*** 로 가려서 돌려줘요.',
    endpoints: {}
  };
  if (isWelcome) {
    out.device = devKey;
    out.name = targetInfo ? targetInfo.name : '';
  } else {
    out.door = door;
  }
  const checks = [
    ['iot03Specification', '/v1.0/iot-03/devices/' + encId + '/specification'],
    ['iot03Functions', '/v1.0/iot-03/devices/' + encId + '/functions'],
    ['devicesSpecifications', '/v1.0/devices/' + encId + '/specifications'],
    ['devicesFunctions', '/v1.0/devices/' + encId + '/functions'],
    ['v2Model', '/v2.0/cloud/thing/' + encId + '/model'],
    ['v2ShadowProperties', '/v2.0/cloud/thing/' + encId + '/shadow/properties'],
    ['deviceDetail', '/v1.0/devices/' + encId],
    ['iot03Status', '/v1.0/iot-03/devices/' + encId + '/status'],
    ['deviceStatus', '/v1.0/devices/' + encId + '/status']
  ];
  if (isWelcome) {
    const now = Date.now();
    /* 현관 환영음 센서 진단: 최근 10분 상태 보고 로그 + 이벤트 로그(데이터 보고 포함)까지 */
    checks.push(['reportLogs', '/v1.0/iot-03/devices/' + encId + '/report-logs', { start_time: now - WELCOME_LOG_WINDOW_MS, end_time: now + 1000, size: 20 }]);
    checks.push(['eventLogs', '/v1.0/iot-03/devices/' + encId + '/logs', { event_types: '7,1,2,3,4,8,9', start_time: now - WELCOME_LOG_WINDOW_MS, end_time: now + 1000, size: 20 }]);
  }
  for (let i = 0; i < checks.length; i++) {
    out.endpoints[checks[i][0]] = await debugCall(env, checks[i][1], checks[i][2]);
  }
  /* 홈 목록은 DP 조회와 직접 관련은 없지만 TUYA_UID(또는 ?uid=) 가 있을 때만 계정 연결 확인용으로 같이 본다 */
  const uid = str(url.searchParams.get('uid')) || str(env.TUYA_UID);
  if (uid) {
    out.endpoints.homes = await debugCall(env, '/v1.0/users/' + encodeURIComponent(uid) + '/homes');
  } else {
    out.endpoints.homes = { skipped: true, note: 'TUYA_UID(또는 ?uid=) 가 없어 건너뛰었어요' };
  }
  return jsonResponse(out, 200, cors);
}

/* ---------------- /door ---------------- */
const ACTION_LABEL = { open: '열기', close: '닫기', stop: '멈춤' };

async function handleDoor(request, env, cors) {
  let body = null;
  try { body = await request.json(); } catch (e) { body = null; }
  if (!body || typeof body !== 'object') {
    return jsonResponse({ ok: false, error: '요청 본문이 올바르지 않아요. {"door":1,"action":"open"} 형식으로 보내 주세요' }, 400, cors);
  }
  const door = Number(body.door);
  const action = str(body.action).toLowerCase();
  if (door !== 1 && door !== 2) {
    return jsonResponse({ ok: false, error: 'door 는 1 또는 2 여야 해요' }, 400, cors);
  }
  if (action !== 'open' && action !== 'close' && action !== 'stop') {
    return jsonResponse({ ok: false, error: 'action 은 open · close · stop 중 하나여야 해요' }, 400, cors);
  }
  const label = '자동문 ' + door + ' ' + ACTION_LABEL[action];
  const deviceId = str(env['DOOR' + door + '_DEVICE_ID']);
  if (!deviceId) {
    return jsonResponse({ ok: false, door: door, action: action, error: '자동문 ' + door + ' 기기 ID(DOOR' + door + '_DEVICE_ID)가 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
  }
  if (!str(env.TUYA_ACCESS_ID) || !str(env.TUYA_ACCESS_SECRET)) {
    return jsonResponse({ ok: false, door: door, action: action, error: '투야 Access ID / Access Secret (TUYA_ACCESS_ID · TUYA_ACCESS_SECRET)이 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
  }

  const fns = await getFunctions(env, deviceId, false);
  if (!fns.ok) {
    return jsonResponse({ ok: false, door: door, action: action, error: fns.error }, 502, cors);
  }
  const res = resolveCommand(env, door, action, fns.functions);
  if (!res.ok) {
    return jsonResponse({ ok: false, door: door, action: action, error: res.error, functions: fns.functions.map(function (f) { return f.code; }) }, 400, cors);
  }

  const sent = [res.command];
  const encId = encodeURIComponent(deviceId);
  const useV2 = isUseV2(env, door);
  const via = useV2 ? 'v2-shadow-properties-issue' : 'v1-device-commands';
  let j;
  let tuyaString = null;
  if (useV2) {
    /* DOORn_USE_V2=1: v2.0 씽 모델 속성 발행으로 제어 (category mc · 커스텀 프로퍼티 기기 대비)
       body: { properties: { <프로퍼티 코드>: <값> } } — 투야 문서 예시에는 properties 를 JSON 문자열로 보내는 형식도 있어서,
       실패하면 문자열 형식으로 한 번 더 시도한다 */
    const props = {};
    for (let i = 0; i < sent.length; i++) props[sent[i].code] = sent[i].value;
    const v2Path = '/v2.0/cloud/thing/' + encId + '/shadow/properties/issue';
    j = await tuyaCall(env, 'POST', v2Path, null, { properties: props });
    if (!j || j.success !== true) {
      const jStr = await tuyaCall(env, 'POST', v2Path, null, { properties: JSON.stringify(props) });
      if (jStr && jStr.success === true) j = jStr;
      else tuyaString = { success: false, code: jStr && jStr.code != null ? jStr.code : null, msg: jStr && jStr.msg ? String(jStr.msg) : '투야 오류' };
    }
  } else {
    j = await tuyaCall(env, 'POST', '/v1.0/devices/' + encId + '/commands', null, { commands: sent });
  }
  const tuya = {
    success: !!(j && j.success === true),
    code: j && j.code != null ? j.code : null,
    msg: j && j.msg ? j.msg : '',
    result: j && j.result !== undefined ? j.result : null,
    tid: j && j.tid ? j.tid : ''
  };
  if (!tuya.success) {
    const failBody = {
      ok: false, door: door, action: action, label: label, error: '투야 제어 실패: ' + tuyaErrText(j),
      sent: sent, how: res.how, via: via, tuya: tuya
    };
    if (tuyaString) failBody.tuyaString = tuyaString;
    return jsonResponse(failBody, 502, cors);
  }
  /* 투야가 result:false 를 돌려줘도 success:true 면 접수된 것 */
  return jsonResponse({ ok: true, door: door, action: action, label: label, sent: sent, how: res.how, via: via, tuya: tuya }, 200, cors);
}

/* ---------------- 인증 (RELAY_SECRET 이 설정돼 있을 때만) ---------------- */
function isAuthorized(request, env) {
  const secret = str(env.RELAY_SECRET);
  if (!secret) return true;
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return safeEqual(m[1].trim(), secret);
}

/* ---------------- fetch 엔트리 ---------------- */
export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    const method = String(request.method || 'GET').toUpperCase();
    let url;
    try { url = new URL(request.url); } catch (e) { return jsonResponse({ ok: false, error: '잘못된 주소예요' }, 400, cors); }

    /* CORS 프리플라이트 */
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    let path = url.pathname.replace(/\/+$/, '');
    if (!path) path = '/';

    if (path === '/health' && method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      return handleHealth(request, env, cors);
    }
    if (path === '/devices' && method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      try {
        if (!str(env.TUYA_ACCESS_ID) || !str(env.TUYA_ACCESS_SECRET)) {
          return jsonResponse({ ok: false, error: '투야 Access ID / Access Secret 이 Cloudflare 환경 변수에 설정되지 않았어요' }, 400, cors);
        }
        return await handleDevices(request, env, url, cors);
      } catch (e) {
        return jsonResponse({ ok: false, error: '기기 조회 중 오류: ' + (e && e.message ? e.message : e) }, 500, cors);
      }
    }
    if (path === '/debug' && method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      try {
        return await handleDebug(request, env, url, cors);
      } catch (e) {
        return jsonResponse({ ok: false, error: '진단 조회 중 오류: ' + (e && e.message ? e.message : e) }, 500, cors);
      }
    }
    if (path === '/welcome-status' && method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      try {
        return await handleWelcomeStatus(request, env, cors);
      } catch (e) {
        return jsonResponse({ ok: false, error: '현관 센서 조회 중 오류: ' + (e && e.message ? e.message : e) }, 500, cors);
      }
    }
    if (path === '/door' && method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      try {
        return await handleDoor(request, env, cors);
      } catch (e) {
        return jsonResponse({ ok: false, error: '자동문 제어 중 오류: ' + (e && e.message ? e.message : e) }, 500, cors);
      }
    }

    return jsonResponse({ ok: false, error: '알 수 없는 경로예요. GET /health · GET /devices · GET /debug · GET /welcome-status · POST /door 를 사용해 주세요' }, 404, cors);
  }
};
