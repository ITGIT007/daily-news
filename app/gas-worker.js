/* "Máy chủ" chạy ngay trong trình duyệt (Web Worker): nạp Code.gs gốc + lớp giả lập, đọc dữ liệu JSON do bộ quét
 * trên GitHub Actions xuất ra. Mọi thay đổi của người dùng (xoá bài, ghim, cài đặt, từ khoá spam…) được tính thành
 * "lớp riêng" so với dữ liệu gốc và trả về luồng chính để lưu trong máy (localStorage). */
importScripts('gas-shim.js?v=__BUILD__');

let VERSION = '', BASE = {}, OVERLAY = { sheets: {}, props: { set: {}, del: [] } }, serverProps = {};
const props = {};

function xhrJson(url) {
  const x = new XMLHttpRequest();
  x.open('GET', url, false);
  try { x.send(null); } catch (e) { return null; }
  if (x.status !== 200) return null;
  try { return JSON.parse(x.responseText); } catch (e) { return null; }
}

const io = {
  props,
  log: m => { try { console.log('[gas]', m); } catch (e) {} },
  loadSheet(name) {
    if (!(name in BASE)) BASE[name] = xhrJson('data/sheets/' + encodeURIComponent(name) + '.json?v=' + VERSION);
    const base = BASE[name];
    const d = OVERLAY.sheets[name];
    if (!base && !d) return null;
    return GasShim.applyDiff(base || [], d, { dropMissing: name === 'Articles' });
  },
  fetchSync(reqs) {
    return reqs.map(q => {
      try {
        const x = new XMLHttpRequest();
        x.open(q.method || 'GET', q.url, false);
        Object.keys(q.headers || {}).forEach(h => { if (!/^(user-agent|accept-language|cache-control)$/i.test(h)) x.setRequestHeader(h, q.headers[h]); });
        if (q.contentType) x.setRequestHeader('Content-Type', q.contentType);
        x.send(q.payload != null ? q.payload : null);
        return { code: x.status, text: x.responseText, headers: {} };
      } catch (e) { return { code: 0, text: '', headers: {}, error: 'Trình duyệt chặn kết nối trực tiếp tới trang này (CORS)' }; }
    });
  }
};

let gas = null;
function boot(init) {
  VERSION = init.version || String(Date.now());
  OVERLAY = init.overlay || OVERLAY;
  OVERLAY.sheets = OVERLAY.sheets || {}; OVERLAY.props = OVERLAY.props || { set: {}, del: [] };
  serverProps = xhrJson('data/props.json?v=' + VERSION) || {};
  Object.assign(props, serverProps, OVERLAY.props.set || {});
  (OVERLAY.props.del || []).forEach(k => delete props[k]);
  gas = GasShim.createGasServices(io);
  Object.keys(gas).forEach(k => { if (k[0] !== '_') self[k] = gas[k]; });
  importScripts('code.js?v=__BUILD__');
  installOverrides();
}

function contentFor(url) {
  if (!/^https?:\/\//i.test(url || '')) return null;
  return xhrJson('data/content/' + GasShim.urlKey(url) + '.json?v=1');
}

function installOverrides() {
  // Mở bài: lấy toàn văn đã được bộ quét tải sẵn
  self.fetchArticleContentUncached_ = function (url) {
    const c = contentFor(url);
    if (c && c.success) return c;
    return { success: false, url, notCached: true, error: 'Bài này chưa có bản tải sẵn (bộ quét lấy toàn văn mỗi 30 phút, một số trang chặn tải tự động). Bấm "Mở bài gốc" để đọc trên trang báo.' };
  };
  self.prefetchArticles_ = function (urls) {
    const out = {};
    (urls || []).slice(0, 6).forEach(u => { const c = contentFor(u); if (c && c.success) out[u] = c; });
    return out;
  };
  // Quét / lấy tin chạy trên GitHub Actions — trình duyệt không tải RSS trực tiếp được (CORS)
  const remoteOnly = { ok: false, success: false, error: 'Quét tin chạy tự động trên GitHub mỗi 30 phút. Muốn quét ngay: mở repo → Actions → "Quét tin" → Run workflow.' };
  ['scanAIRadarNow', 'fetchAndStoreNews', 'scanAIRadarScheduled', 'fetchNewsNow'].forEach(n => { if (typeof self[n] === 'function') self[n] = () => remoteOnly; });
  if (typeof self.translateWithDeepL_ === 'function') {
    const orig = self.translateWithDeepL_;
    self.translateWithDeepL_ = function () {
      const r = orig.apply(null, arguments);
      if (r && !r.success && /CORS|kết nối|code 0|HTTP 0/i.test(r.error || '')) r.error = 'DeepL không cho phép dịch trực tiếp từ trình duyệt. Dùng tính năng Tóm tắt Gemini thay thế.';
      return r;
    };
  }
}

function collectOverlay() {
  const sheets = gas._spreadsheet.loadedSheets();
  Object.keys(sheets).forEach(n => {
    const s = sheets[n];
    if (!s || !s.dirty) return;
    s._trim();
    const d = GasShim.diffSheet(BASE[n] || [], s._v);
    if (d) OVERLAY.sheets[n] = d; else delete OVERLAY.sheets[n];
    s.dirty = false;
  });
  const set = {}, del = [];
  Object.keys(props).forEach(k => { if (serverProps[k] !== props[k]) set[k] = props[k]; });
  Object.keys(serverProps).forEach(k => { if (!(k in props)) del.push(k); });
  OVERLAY.props = { set, del };
  return OVERLAY;
}

self.onmessage = function (ev) {
  const m = ev.data || {};
  if (m.type === 'init') {
    try { boot(m); self.postMessage({ type: 'ready' }); }
    catch (e) { self.postMessage({ type: 'ready', error: String(e && e.message || e) }); }
    return;
  }
  if (m.type === 'call') {
    let res, err = null;
    try {
      const fn = self[m.fn];
      if (typeof fn !== 'function' || /_$/.test(m.fn)) throw new Error('Không có hàm ' + m.fn);
      res = fn.apply(null, m.args || []);
      res = res === undefined ? null : JSON.parse(JSON.stringify(res));
    } catch (e) { err = { message: String(e && e.message || e), name: 'ScriptError' }; }
    let overlay = null;
    try { overlay = collectOverlay(); } catch (e) {}
    self.postMessage({ type: 'result', id: m.id, result: res, error: err, overlay });
  }
};
