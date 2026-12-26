/* =====================================================================
   🚪 HL105 v18.14 — 투야(Tuya / Smart Life) 자동문 중계 Cloudflare Worker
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

   [주소]
     GET  /health   → 설정 상태 (비밀값은 절대 돌려주지 않음 · true/false 만)
     GET  /devices  → 두 자동문의 이름·온라인·DP(기능) 목록·현재 상태 · 자동 감지 결과 미리보기
     GET  /devices?all=1  (또는 &uid=...) → 계정의 전체 기기 목록 (TUYA_UID 필요)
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

const WORKER_VER = 'v18.14';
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
      door2DpOverride: !!str(env.DOOR2_DP_CODE)
    }
  }, 200, cors);
}

/* ---------------- /devices ---------------- */
async function readDoorInfo(env, door) {
  const id = str(env['DOOR' + door + '_DEVICE_ID']);
  if (!id) return { configured: false };
  const encId = encodeURIComponent(id);

  const detail = await tuyaCall(env, 'GET', '/v1.0/devices/' + encId);
  const info = { configured: true, door: door, deviceId: id, expectedName: door === 1 ? '자동 오픈' : 'Curtain Motor Battery Version 3' };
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
  const j = await tuyaCall(env, 'POST', '/v1.0/devices/' + encodeURIComponent(deviceId) + '/commands', null, { commands: sent });
  const tuya = {
    success: !!(j && j.success === true),
    code: j && j.code != null ? j.code : null,
    msg: j && j.msg ? j.msg : '',
    result: j && j.result !== undefined ? j.result : null,
    tid: j && j.tid ? j.tid : ''
  };
  if (!tuya.success) {
    return jsonResponse({
      ok: false, door: door, action: action, label: label, error: '투야 제어 실패: ' + tuyaErrText(j),
      sent: sent, how: res.how, tuya: tuya
    }, 502, cors);
  }
  /* 투야가 result:false 를 돌려줘도 success:true 면 접수된 것 */
  return jsonResponse({ ok: true, door: door, action: action, label: label, sent: sent, how: res.how, tuya: tuya }, 200, cors);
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
    if (path === '/door' && method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ ok: false, error: '보안 토큰(Bearer)이 필요하거나 일치하지 않아요' }, 401, cors);
      try {
        return await handleDoor(request, env, cors);
      } catch (e) {
        return jsonResponse({ ok: false, error: '자동문 제어 중 오류: ' + (e && e.message ? e.message : e) }, 500, cors);
      }
    }

    return jsonResponse({ ok: false, error: '알 수 없는 경로예요. GET /health · GET /devices · POST /door 를 사용해 주세요' }, 404, cors);
  }
};
