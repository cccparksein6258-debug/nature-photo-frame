/* =====================================================================
   v18.16 — HL105 원격 QR 리모컨 전용 Service Worker
   - scope: ./qr-relay.html (이 페이지 하나만 제어 — index.html / 자동 업데이트와 완전 분리)
   - qr-relay.html: network-first (항상 최신, 오프라인일 때만 캐시 폴백)
   - 아이콘·매니페스트: stale-while-revalidate (빠른 열기)
   - 그 밖의 JS·폰트·다른 페이지: 손대지 않음 (브라우저 기본 처리 → 낡은 JS를 가두지 않음)
   ===================================================================== */
var QR_SW_VER = 'v18.16';
var CACHE = 'hl105-qr-relay-' + QR_SW_VER;
var SCOPE_PATH = new URL('./qr-relay.html', self.location.href).pathname;
var SHELL = [
  './qr-relay.html',
  './qr-relay.webmanifest',
  './img/qr-relay-icon-192.png',
  './img/qr-relay-icon-512.png',
  './img/qr-relay-icon-maskable-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k.indexOf('hl105-qr-relay-') === 0 && k !== CACHE) return caches.delete(k);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isIconOrManifest(url) {
  var p = url.pathname;
  return p.indexOf('/img/qr-relay-icon-') >= 0 || p.indexOf('qr-relay.webmanifest') >= 0;
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;            // ntfy 릴레이 등 외부 요청은 건드리지 않음
  if (url.pathname.indexOf(SCOPE_PATH) !== 0) return;          // qr-relay.html 이외 경로는 브라우저 기본 처리

  /* qr-relay.html 문서: network-first */
  if (req.mode === 'navigate' || url.pathname === SCOPE_PATH) {
    event.respondWith(
      fetch(req, { cache: 'no-store' }).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { c.put('./qr-relay.html', copy); });
        }
        return res;
      }).catch(function () {
        return caches.match('./qr-relay.html').then(function (hit) {
          return hit || new Response('<h1>HL105 QR</h1><p>오프라인 상태예요. 인터넷에 연결한 뒤 다시 열어 주세요.</p>', {
            status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }
          });
        });
      })
    );
    return;
  }

  /* 아이콘·매니페스트: stale-while-revalidate */
  if (isIconOrManifest(url)) {
    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match(req, { ignoreSearch: true }).then(function (cached) {
          var net = fetch(req).then(function (res) {
            if (res && res.ok) cache.put(req, res.clone());
            return res;
          }).catch(function () { return cached; });
          return cached || net;
        });
      })
    );
  }
  /* js/jsQR.js · 폰트 등은 가로채지 않음 (최신 파일을 그대로 사용) */
});
