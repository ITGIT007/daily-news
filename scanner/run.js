// Bộ quét tin chạy trong GitHub Actions (mỗi 30 phút).
// Chạy CHÍNH Code.gs của ứng dụng (lấy tin RSS, lọc trùng, dọn bài cũ, AI Radar) trên lớp giả lập Google, rồi
// tải sẵn toàn văn bài mới để điện thoại mở bài là có ngay. Dữ liệu đọc/ghi ở thư mục dữ liệu (nhánh `data`).
//
//   node scanner/run.js <thư-mục-dữ-liệu> [--no-content] [--content-limit=N]
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { fetchMany } = require('./http');
const Shim = require('../app/gas-shim.js');

const DATA = path.resolve(process.argv[2] || 'data');
const ARGS = process.argv.slice(3);
const NO_CONTENT = ARGS.includes('--no-content');
const CONTENT_LIMIT = parseInt((ARGS.find(a => a.startsWith('--content-limit=')) || '').split('=')[1] || '220', 10);
const SHEETS = path.join(DATA, 'sheets');
const CONTENT = path.join(DATA, 'content');
const SEED = path.join(__dirname, '..', 'seed', 'sheets');
fs.mkdirSync(SHEETS, { recursive: true });
fs.mkdirSync(CONTENT, { recursive: true });

// Không bao giờ ghi khoá bí mật ra file dữ liệu công khai
const SECRET_RE = /(api_?key|apikey|secret|token|password|pin)$/i;
const VOLATILE_RE = /^(fetchRotateIdx_tmp)$/;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const props = readJson(path.join(DATA, 'props.json'), {});
if (process.env.GEMINI_API_KEY) props.geminiApiKey = process.env.GEMINI_API_KEY.trim();
if (process.env.DEEPL_API_KEY) props.deeplApiKey = process.env.DEEPL_API_KEY.trim();

const warm = new Map(); // URL → phản hồi đã tải trước (song song) cho bước tách nội dung
const io = {
  props,
  log: m => console.log(String(m)),
  sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 5000)),
  loadSheet(name) {
    const f = path.join(SHEETS, name + '.json');
    if (fs.existsSync(f)) return readJson(f, null);
    const s = path.join(SEED, name + '.json');
    if (fs.existsSync(s)) { console.log('🌱 Dùng dữ liệu khởi tạo cho sheet ' + name); return readJson(s, null); }
    return null;
  },
  fetchSync(reqs) {
    const out = new Array(reqs.length), need = [], idx = [];
    reqs.forEach((q, i) => {
      if (q.method === 'GET' && warm.has(q.url)) { out[i] = warm.get(q.url); warm.delete(q.url); }
      else { need.push(q); idx.push(i); }
    });
    if (need.length) {
      const res = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'fetch-child.js')], {
        input: JSON.stringify(need), maxBuffer: 512 * 1024 * 1024, encoding: 'utf8', timeout: 180000
      }));
      res.forEach((r, j) => (out[idx[j]] = r));
    }
    return out;
  }
};

const gas = Shim.createGasServices(io);
const ctx = vm.createContext(Object.assign({ console, URL, URLSearchParams, TextEncoder, TextDecoder, setTimeout, clearTimeout }, gas));
const code = fs.readFileSync(path.join(__dirname, '..', 'app', 'Code.gs'), 'utf8');
vm.runInContext(code + '\n;globalThis.__run=function(n,a){return globalThis[n]?globalThis[n].apply(null,a||[]):eval(n).apply(null,a||[]);};', ctx, { filename: 'Code.gs' });
const call = (name, ...args) => ctx.__run(name, args);

function saveSheets() {
  const sheets = gas._spreadsheet.loadedSheets();
  Object.keys(sheets).forEach(n => {
    const s = sheets[n];
    if (!s) return;
    if (s.dirty || !fs.existsSync(path.join(SHEETS, n + '.json'))) {
      s._trim();
      fs.writeFileSync(path.join(SHEETS, n + '.json'), JSON.stringify(s._v));
    }
  });
}
function saveProps() {
  const pub = {};
  Object.keys(props).sort().forEach(k => { if (!SECRET_RE.test(k) && !VOLATILE_RE.test(k)) pub[k] = props[k]; });
  fs.writeFileSync(path.join(DATA, 'props.json'), JSON.stringify(pub, null, 1));
}

function sheetRows(name) { const s = gas._spreadsheet.getSheetByName(name); return s ? s._v : []; }

async function prefetchContent(deadline) {
  // Bài cần có toàn văn: mọi bài trong Articles (mới nhất trước) + tin AI Radar 30 ngày gần đây (trừ link Google News)
  const want = [];
  const seen = new Set();
  const art = sheetRows('Articles').slice(1).filter(r => r[2]).sort((a, b) => String(b[8] || b[7]).localeCompare(String(a[8] || a[7])));
  art.forEach(r => want.push(r[2]));
  const cut = Date.now() - 30 * 86400000;
  const radar = sheetRows('AIRadar').slice(1).filter(r => r[2] && !/news\.google\.com/.test(r[2]) && (r[10] === true || Date.parse(r[7] || r[8]) >= cut))
    .sort((a, b) => String(b[8] || b[7]).localeCompare(String(a[8] || a[7])));
  // Xen kẽ để cả 2 loại đều được tải trong giới hạn mỗi lượt
  const R = radar.map(r => r[2]);
  const merged = [];
  for (let i = 0; i < Math.max(want.length, R.length); i++) { if (want[i]) merged.push(want[i]); if (R[i]) merged.push(R[i]); }

  const keep = new Set(merged.map(u => Shim.urlKey(u) + '.json'));
  const failLog = readJson(path.join(DATA, 'content-fail.json'), {});
  const todo = [];
  for (const u of merged) {
    if (seen.has(u)) continue; seen.add(u);
    const f = path.join(CONTENT, Shim.urlKey(u) + '.json');
    if (fs.existsSync(f)) continue;
    const fl = failLog[u];
    if (fl && (fl.n >= 3 || Date.now() - fl.t < 3 * 3600000)) continue; // lỗi rồi: thử lại tối đa 3 lần, cách nhau 3 giờ
    todo.push(u);
    if (todo.length >= CONTENT_LIMIT) break;
  }
  console.log('📄 Cần tải toàn văn: ' + todo.length + ' bài');
  const mobileUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  let ok = 0, fail = 0;
  for (let b = 0; b < todo.length && Date.now() < deadline; b += 24) {
    const batch = todo.slice(b, b + 24);
    const res = await fetchMany(batch.map(u => ({ url: u, method: 'GET', headers: { 'User-Agent': mobileUA, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'vi-VN,vi;q=0.9,en;q=0.8' }, timeoutMs: 20000 })), 12);
    batch.forEach((u, i) => warm.set(u, res[i]));
    for (const u of batch) {
      let r;
      try { r = call('fetchArticleContentUncached_', u); } catch (e) { r = { success: false, error: e.message }; }
      warm.delete(u);
      if (r && r.success && r.content) {
        fs.writeFileSync(path.join(CONTENT, Shim.urlKey(u) + '.json'), JSON.stringify({ success: true, title: r.title, content: r.content, url: u, fetchedAt: new Date().toISOString() }));
        delete failLog[u]; ok++;
      } else {
        const fl = failLog[u] || { n: 0 }; failLog[u] = { n: fl.n + 1, t: Date.now(), e: String((r && r.error) || '').slice(0, 120) }; fail++;
      }
    }
  }
  // Dọn: bỏ file nội dung của bài đã bị xoá khỏi danh sách
  let removed = 0;
  fs.readdirSync(CONTENT).forEach(f => { if (!keep.has(f)) { fs.unlinkSync(path.join(CONTENT, f)); removed++; } });
  Object.keys(failLog).forEach(u => { if (!seen.has(u)) delete failLog[u]; });
  fs.writeFileSync(path.join(DATA, 'content-fail.json'), JSON.stringify(failLog));
  console.log('📄 Toàn văn: +' + ok + ' bài, lỗi ' + fail + ', dọn ' + removed + ' file cũ');
}

(async () => {
  const t0 = Date.now();
  const stats = { startedAt: new Date(t0).toISOString() };
  try { call('fetchAndStoreNews'); stats.news = 'ok'; } catch (e) { console.error('❌ fetchAndStoreNews: ' + e.stack); stats.news = e.message; }
  try { const r = call('scanAIRadarScheduled', { triggerUid: 'github-actions' }); stats.radar = r; } catch (e) { console.error('❌ scanAIRadar: ' + e.stack); stats.radar = e.message; }
  // Bản tin AI tóm tắt hằng ngày — chỉ khi đã đặt secret GEMINI_API_KEY, từ 6h sáng giờ VN
  try {
    const vnHour = (new Date().getUTCHours() + 7) % 24;
    if (props.geminiApiKey && vnHour >= 6 && !props['radarBrief_' + call('todayVN_')]) {
      const r = call('getAIRadarBrief_', true); stats.brief = r && r.ok ? 'ok' : (r && r.error);
    }
  } catch (e) { stats.brief = e.message; }
  saveSheets(); saveProps();
  if (!NO_CONTENT) {
    try { await prefetchContent(t0 + 14 * 60000); } catch (e) { console.error('❌ content: ' + e.stack); }
  }
  const arts = sheetRows('Articles').length - 1, radar = sheetRows('AIRadar').length - 1;
  const meta = { updatedAt: new Date().toISOString(), articles: arts, radar, contentFiles: fs.readdirSync(CONTENT).length, tookSec: Math.round((Date.now() - t0) / 1000), last: stats };
  fs.writeFileSync(path.join(DATA, 'meta.json'), JSON.stringify(meta, null, 1));
  console.log('✅ Xong: ' + JSON.stringify(meta));
})();
