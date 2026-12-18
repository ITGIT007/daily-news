// ============================================================
// ⚙️ CẤU HÌNH
// ============================================================
const SPREADSHEET_ID = "github-data"; // bản GitHub: dữ liệu nằm ở nhánh data của repo, không dùng Google Sheet
const SHEET_ARTICLES = "Articles";
const SHEET_CONFIG   = "Config";
const SHEET_SETTINGS = "AppSettings";
const SHEET_HIGHLIGHTS = "Highlights";
const SHEET_SPAM_KEYWORDS = "SpamKeywords";
const SHEET_SPAM_OVERRIDES = "SpamOverrides";
const SHEET_SOURCE_NOISE = "SourceNoise"; // đoạn text người dùng đánh dấu "rác" khi đọc — áp dụng lọc riêng theo từng domain nguồn
const DAYS_TO_KEEP   = 30;
const MAX_PER_SOURCE = 5;
// FIX: TTL tăng lên vì invalidateCache() đã được gọi tường minh mỗi khi dữ liệu thay đổi
// (fetchAndStoreNews/addSource/deleteSource/toggleSource) — cache dài hơn vẫn luôn đúng dữ liệu.
const CACHE_TTL_SEC  = 1800;
// Kích thước mỗi mảnh cache — dưới giới hạn 100KB/key của CacheService để chứa được dữ liệu lớn
const CACHE_CHUNK_SIZE = 90000;

// ============================================================
// 🧰 HELPER CHUNG (2026-12)
// ============================================================
// Mở Spreadsheet 1 LẦN mỗi lượt thực thi — trước đây safeGetSheet() gọi SpreadsheetApp.openById() lại từ đầu ở mỗi lần
// dùng (1 request có thể mở 5-10 lần), tốn thêm thời gian vô ích.
let _ssCache = null;
function ss_() { return _ssCache || (_ssCache = SpreadsheetApp.openById(SPREADSHEET_ID)); }

// Chỉ chạy setupSheets_() đầy đủ khi phiên bản cấu trúc thay đổi — trước đây initApp() gọi setupSheets_() MỖI LẦN mở app
// (kiểm tra 7 sheet + đọc header), làm chậm lúc khởi động. fetchAndStoreNews() chạy nền vẫn kiểm tra đầy đủ mỗi giờ.
const SHEETS_SETUP_VERSION = '2026-12-05';
function ensureSheets_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('sheetsSetupVersion') === SHEETS_SETUP_VERSION) return;
  setupSheets_();
  props.setProperty('sheetsSetupVersion', SHEETS_SETUP_VERSION);
}

// ── API key lưu trong Script Properties (không còn nằm trong Sheet công khai) ──
const SECRET_KEYS = ['geminiApiKey', 'deeplApiKey'];
function isSecretKey_(k) { return SECRET_KEYS.indexOf(k + '') >= 0; }
function getSecret_(k) {
  migrateSecretsFromSheet_();
  return (PropertiesService.getScriptProperties().getProperty(k) || '').trim();
}
// Chuyển key cũ từ sheet AppSettings sang Script Properties 1 lần, rồi xoá trắng ô trong sheet.
function migrateSecretsFromSheet_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('secretsMigratedV1') === '1') return;
  try {
    const sheet = safeGetSheet(SHEET_SETTINGS);
    if (sheet) {
      const raw = sheet.getDataRange().getValues();
      for (let i = 1; i < raw.length; i++) {
        const k = raw[i][0] + '', v = (raw[i][1] != null ? raw[i][1] + '' : '').trim();
        if (isSecretKey_(k) && v) {
          if (!props.getProperty(k)) props.setProperty(k, v);
          sheet.getRange(i + 1, 2).setValue('');
          sheet.getRange(i + 1, 3).setValue('Đã chuyển sang Script Properties');
        }
      }
    }
    props.setProperty('secretsMigratedV1', '1');
  } catch (e) { logError('migrateSecretsFromSheet_', e.message); }
}

// ── Khoá PIN cho thao tác ghi/xoá ──
// Mọi hàm public trong Code.gs đều gọi được qua google.script.run bởi BẤT KỲ AI mở được URL web app. Đặt Script Property
// APP_PIN (Apps Script → Cài đặt dự án → Thuộc tính tập lệnh) để bắt buộc nhập PIN trước khi ghi/xoá. Chưa đặt APP_PIN
// thì mọi thứ chạy như cũ. Chủ sở hữu script (đang đăng nhập đúng tài khoản, hoặc chạy trong editor) luôn được phép.
function isOwner_() {
  try {
    const a = Session.getActiveUser().getEmail(), e = Session.getEffectiveUser().getEmail();
    return !!a && a === e;
  } catch (err) { return false; }
}
function checkPin_(pin) {
  const required = (PropertiesService.getScriptProperties().getProperty('APP_PIN') || '').trim();
  if (!required) return true;
  if (pin != null && (pin + '') === required) return true;
  return isOwner_();
}
// Client tự gắn {__pin:'...'} làm tham số CUỐI cho các hàm được bảo vệ — tách ra rồi gọi hàm thật (tên có "_" ở cuối nên
// không gọi trực tiếp được từ trình duyệt).
function guarded_(fn, argsLike) {
  const args = Array.prototype.slice.call(argsLike);
  let pin = null;
  const last = args.length ? args[args.length - 1] : null;
  if (last && typeof last === 'object' && Object.prototype.hasOwnProperty.call(last, '__pin')) { pin = last.__pin; args.pop(); }
  if (!checkPin_(pin)) return { ok: false, success: false, pinRequired: true, error: 'Cần nhập mã PIN để thực hiện thao tác này' };
  return fn.apply(null, args);
}

// ── Khoá chống chạy chồng giữa trigger lấy tin hằng giờ và các thao tác xoá/ghi lại sheet Articles từ app ──
function withArticlesLock_(fn, waitMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 20000)) return { ok: false, error: 'Hệ thống đang cập nhật tin, vui lòng thử lại sau ít phút' };
  try { return fn(); } finally { lock.releaseLock(); }
}

// ── Ngày giờ: mọi pubDate/fetchDate lưu chuẩn ISO (UTC) — trước đây cùng 1 cột lẫn 4-5 định dạng khác nhau từ RSS ──
function toIsoDate_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  const str = (v == null ? '' : v + '').trim();
  if (!str) return '';
  const d = new Date(str);
  return isNaN(d.getTime()) ? '' : d.toISOString();
}
function todayVN_() { return Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'yyyy-MM-dd'); }

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('NewsReader')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport','width=device-width,initial-scale=1,viewport-fit=cover');
}

// ============================================================
// initApp
// ============================================================
// ============================================================
// Nhật ký lỗi — lưu vòng tối đa 50 lỗi gần nhất, xem được trực tiếp trong Cài đặt thay vì phải vào Apps Script
// editor xem Execution log (không phải ai cũng quen thao tác đó).
// ============================================================
const ERROR_LOG_PROP_KEY='errorLogV1';
const ERROR_LOG_MAX=50;
function logError(context,message){
  try{
    const props=PropertiesService.getScriptProperties();
    let log=[];
    try{log=JSON.parse(props.getProperty(ERROR_LOG_PROP_KEY)||'[]');}catch(e){}
    log.push({time:new Date().toISOString(),context:context+'',message:((message||'')+'').slice(0,500)});
    if(log.length>ERROR_LOG_MAX)log=log.slice(log.length-ERROR_LOG_MAX);
    props.setProperty(ERROR_LOG_PROP_KEY,JSON.stringify(log));
  }catch(e){/* không throw thêm nếu chính logError lỗi — tránh vòng lặp lỗi chồng lỗi */}
}
function getErrorLogs_(){
  try{
    const log=JSON.parse(PropertiesService.getScriptProperties().getProperty(ERROR_LOG_PROP_KEY)||'[]');
    return log.slice().reverse(); // mới nhất trước
  }catch(e){return[];}
}
function clearErrorLogs_(){
  try{PropertiesService.getScriptProperties().deleteProperty(ERROR_LOG_PROP_KEY);return{ok:true};}
  catch(e){return{ok:false,error:e.message};}
}
function initApp() {
  try {
    ensureSheets_();
    return { ok:true, topics:getTopics(), stats:getStats(), appSettings:getAppSettings() };
  } catch(e) {
    logError('initApp',e.message);
    return { ok:false, error:e.message, topics:[], stats:emptyStats(), appSettings:{} };
  }
}

// ============================================================
// getArticles — FIX: timezone VN cho ageDays
// ============================================================
// ============================================================
// Chunked cache — vượt qua giới hạn 100KB/key của CacheService
// để cache vẫn hoạt động đúng dù dữ liệu lớn (hàng chục nghìn bài).
// Lưu dạng MẢNG (không phải object) để giảm ~50% dung lượng JSON
// (object lặp lại tên field ở mỗi dòng, mảng thì không).
// ============================================================
const ARTICLE_HEADERS = ['id','title','link','description','source','topic','topicLabel','pubDate','fetchDate','imageUrl'];

function rowsToObjects(rawArrays) {
  return rawArrays.map(r => {
    const o = {};
    ARTICLE_HEADERS.forEach((h,i) => o[h] = r[i]!=null ? r[i]+'' : '');
    return o;
  });
}

function getCachedRows() {
  try {
    const cache = CacheService.getScriptCache();
    const meta = cache.get('rows_v4_meta');
    if (!meta) return null;
    const chunkCount = parseInt(meta);
    if (!chunkCount || chunkCount <= 0) return null;
    const keys = [];
    for (let i=0; i<chunkCount; i++) keys.push('rows_v4_'+i);
    const chunks = cache.getAll(keys);
    let combined = '';
    for (let i=0; i<chunkCount; i++) {
      const part = chunks['rows_v4_'+i];
      if (part == null) return null; // thiếu mảnh -> cache miss, đọc lại từ sheet
      combined += part;
    }
    const rawArrays = JSON.parse(combined);
    return rowsToObjects(rawArrays);
  } catch(e) {
    Logger.log('getCachedRows error: '+e.message);
    return null;
  }
}

// rows truyền vào là mảng OBJECT (đã map từ sheet) — hàm này tự nén lại thành mảng gọn trước khi cache
function setCachedRows(rows) {
  try {
    const cache = CacheService.getScriptCache();
    const rawArrays = rows.map(o => ARTICLE_HEADERS.map(h => o[h]||''));
    const json = JSON.stringify(rawArrays);
    const chunkCount = Math.ceil(json.length / CACHE_CHUNK_SIZE) || 1;
    const puts = {};
    for (let i=0; i<chunkCount; i++) {
      puts['rows_v4_'+i] = json.substring(i*CACHE_CHUNK_SIZE, (i+1)*CACHE_CHUNK_SIZE);
    }
    puts['rows_v4_meta'] = chunkCount+'';
    cache.putAll(puts, CACHE_TTL_SEC);
  } catch(e) {
    Logger.log('setCachedRows error (dữ liệu quá lớn để cache, sẽ đọc trực tiếp sheet lần sau): '+e.message);
  }
}

function clearCachedRows() {
  try {
    const cache = CacheService.getScriptCache();
    const meta = cache.get('rows_v4_meta');
    const keys = ['rows_v4_meta'];
    if (meta) { const n=parseInt(meta)||0; for (let i=0;i<n;i++) keys.push('rows_v4_'+i); }
    cache.removeAll(keys);
  } catch(e) {}
}

// ============================================================
// getArticles — FIX: dùng chunked cache, tránh đọc lại toàn bộ
// sheet mỗi request khi số lượng bài lớn (hàng chục nghìn dòng)
// ============================================================
// ============================================================
// Spam filter — kiểm tra động theo từ điển hiện tại (không gắn cứng vào Sheet)
// ============================================================
function getSpamKeywordsCached() {
  try {
    const cached = CacheService.getScriptCache().get('spam_kw');
    if (cached) return JSON.parse(cached);
    const sheet = safeGetSheet(SHEET_SPAM_KEYWORDS);
    let kws = [];
    if (sheet) {
      const raw = sheet.getDataRange().getValues();
      kws = raw.slice(1).map(r => (r[0]+'').toLowerCase().trim()).filter(k => k);
    }
    try { CacheService.getScriptCache().put('spam_kw', JSON.stringify(kws), 300); } catch(e) {}
    return kws;
  } catch(e) { return []; }
}
function getSpamOverridesCached() {
  try {
    const cached = CacheService.getScriptCache().get('spam_ov');
    if (cached) return JSON.parse(cached);
    const sheet = safeGetSheet(SHEET_SPAM_OVERRIDES);
    let map = {};
    if (sheet) {
      const raw = sheet.getDataRange().getValues();
      raw.slice(1).forEach(r => { if(r[0]) map[r[0]+''] = (r[1]+''); });
    }
    try { CacheService.getScriptCache().put('spam_ov', JSON.stringify(map), 300); } catch(e) {}
    return map;
  } catch(e) { return {}; }
}
function invalidateSpamCache() {
  try { CacheService.getScriptCache().removeAll(['spam_kw','spam_ov']); } catch(e) {}
}
// Trả về true nếu bài này được coi là spam — override thủ công luôn ưu tiên cao hơn từ khoá
// PERF: nhận vào 1 RegExp đã biên dịch sẵn (build 1 lần/request qua buildSpamRegex) thay vì mảng keywords
// để so khớp — tránh lặp N từ khoá × M bài viết (VD 1000 từ khoá × 6500 bài = hàng triệu lượt indexOf mỗi request).
function buildSpamRegex(keywords) {
  if (!keywords || !keywords.length) return null;
  try {
    const escaped = keywords.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // FIX: thêm ranh giới từ kiểu Unicode — không dùng \b chuẩn vì \b dựa trên lớp ký tự \w (chỉ nhận a-z/0-9/_
    // thuần ASCII), coi các chữ cái có dấu tiếng Việt là "ngoài từ" một cách sai lệch, khiến \b không hoạt động
    // đúng với văn bản tiếng Việt. Dùng \p{L}/\p{N} (chữ cái/chữ số theo chuẩn Unicode, nhận diện đúng cả ký tự có
    // dấu) trong lookaround để đảm bảo từ khoá không bị khớp nhầm vào GIỮA 1 từ dài hơn (VD "chó" không khớp nhầm
    // vào giữa "chót", "chọn"...).
    const pattern = escaped.map(k => '(?<![\\p{L}\\p{N}])'+k+'(?![\\p{L}\\p{N}])').join('|');
    return new RegExp(pattern, 'iu');
  } catch(e) {
    // Fallback nếu môi trường không hỗ trợ lookbehind/Unicode property escape — dùng bản không ranh giới như cũ
    try { const escaped = keywords.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); return new RegExp(escaped.join('|'), 'i'); } catch(e2) { return null; }
  }
}
function isArticleSpam(a, spamRegex, overrides) {
  const ov = overrides[a.id];
  if (ov === 'notspam') return false;
  if (ov === 'spam') return true;
  if (!spamRegex) return false;
  const text = ((a.title||'')+' '+(a.description||'')).toLowerCase();
  return spamRegex.test(text);
}
// Trả về true nếu `keyword` khớp trong `text` theo đúng ranh giới từ kiểu Unicode (không khớp giữa 1 từ dài hơn).
function keywordMatchesBounded(keyword, text) {
  try {
    const esc = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![\\p{L}\\p{N}])'+esc+'(?![\\p{L}\\p{N}])', 'iu').test(text);
  } catch(e) { return text.indexOf(keyword) >= 0; }
}
// Trả về lý do + danh sách từ khoá khớp — dùng để hiển thị highlight trong danh sách Spam.
// Chỉ gọi cho các bài ĐÃ xác định là spam (tập nhỏ) nên vẫn dùng mảng keywords để biết từ nào khớp.
function getSpamReason(a, keywords, overrides) {
  const ov = overrides[a.id];
  if (ov === 'notspam') return {isSpam:false, reason:'', matched:[]};
  if (ov === 'spam') return {isSpam:true, reason:'manual', matched:[]};
  if (!keywords.length) return {isSpam:false, reason:'', matched:[]};
  const text = ((a.title||'')+' '+(a.description||'')).toLowerCase();
  const matched = keywords.filter(k => k && keywordMatchesBounded(k, text));
  return {isSpam: matched.length>0, reason: matched.length?'keyword':'', matched: matched};
}

// Tải toàn bộ rows từ cache/sheet — dùng chung cho getArticles, getSpamArticles, getArticleIdsForFilter...
function loadArticleRows() {
  let rows = getCachedRows();
  if (!rows) {
    const sheet = safeGetSheet(SHEET_ARTICLES);
    if (!sheet) return [];
    const raw = sheet.getDataRange().getValues();
    if (raw.length <= 1) return [];
    const headers = raw[0];
    rows = raw.slice(1).map(r => {
      const o = {};
      headers.forEach((h,i) => o[h] = r[i]!=null ? r[i].toString() : '');
      return o;
    });
    setCachedRows(rows);
  }
  return rows;
}
// Lọc theo khoảng ngày tuỳ chỉnh (ưu tiên) hoặc ageDays (số ngày gần đây, theo giờ VN) — dùng chung
function applyDateFilter(filtered, ageDays, dateFrom, dateTo) {
  if (dateFrom || dateTo) {
    const fromTs = dateFrom ? new Date(dateFrom+'T00:00:00+07:00').getTime() : -Infinity;
    const toTs = dateTo ? new Date(dateTo+'T23:59:59+07:00').getTime() : Infinity;
    return filtered.filter(a => {
      try { const p=new Date(a.pubDate).getTime(); return isNaN(p)?true:(p>=fromTs && p<=toTs); } catch(e){return true;}
    });
  }
  const days = parseInt(ageDays);
  // 2026-12: "1 ngày" = 24 giờ qua (trước tính từ 0 giờ hôm nay → mở app lúc 1–6 giờ sáng gần như trống)
  if (days === 1) {
    const cut = Date.now() - 24*3600*1000;
    return filtered.filter(a => { try { const p=new Date(a.pubDate).getTime(); return isNaN(p)?true:p>=cut; } catch(e){return true;} });
  }
  if (!isNaN(days) && days > 0) {
    const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
    const nowVN = new Date(Date.now() + VN_OFFSET_MS);
    const cutoffVN = new Date(Date.UTC(nowVN.getUTCFullYear(), nowVN.getUTCMonth(), nowVN.getUTCDate() - days + 1));
    const cutoffUTC = new Date(cutoffVN.getTime() - VN_OFFSET_MS);
    return filtered.filter(a => {
      try { const p=new Date(a.pubDate); return isNaN(p)?true:p>=cutoffUTC; } catch(e){return true;}
    });
  }
  return filtered;
}
// Trả về tối đa N bài mới nhất của MỖI nguồn, CHỈ TÍNH các bài đăng trong `hoursRecent` giờ gần đây (mặc định 12h)
// — không giới hạn tổng số như getArticles chỉ trả 20 bài/trang. Dùng cho "Top tin" hiển thị lúc mở app, đảm bảo
// MỌI nguồn đều có đại diện thay vì chỉ lấy 20 bài mới nhất toàn cục (dễ bị vài nguồn đăng nhiều bài chiếm hết chỗ,
// các nguồn đăng ít bị mất hút hoàn toàn), đồng thời không lôi lại tin cũ đã quá hạn từ nhiều ngày trước.
function getTopDigestBySource(perSource, hoursRecent) {
  try {
    const n = Math.max(1, parseInt(perSource) || 2);
    const hrs = Math.max(1, parseInt(hoursRecent) || 12);
    const cutoff = new Date(Date.now() - hrs * 3600000);
    const rows = loadArticleRows();
    if (!rows.length) return {articles:[], hotCount:0, generatedAt:new Date().toISOString()};
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    const recent = rows.filter(a => !isArticleSpam(a, spamRegex, spamOv) && new Date(a.pubDate) >= cutoff)
      .sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate)).slice(0, 400);
    // 1) Gom các bài cùng sự kiện từ NHIỀU nguồn khác nhau → "🔥 Nhiều báo cùng đưa"
    const toks = recent.map(a => radarTokens_(a.title));
    const used = new Array(recent.length).fill(false), clusters = [];
    for (let i=0; i<recent.length; i++) {
      if (used[i]) continue;
      const members=[i], srcs={}; srcs[recent[i].source]=1;
      for (let j=i+1; j<recent.length; j++) {
        if (used[j] || srcs[recent[j].source]) continue;
        if (titleSimilar_(toks[i], toks[j])) { members.push(j); srcs[recent[j].source]=1; }
      }
      const cov = Object.keys(srcs).length;
      if (cov >= 2) { members.forEach(m=>used[m]=true); clusters.push({members, cov}); }
    }
    // Gộp 2 cụm cùng 1 sự kiện nhưng các báo đặt tít khác hẳn nhau (chung ≥4 từ khoá)
    const looseSim = (ta, tb) => { const sb={}; tb.forEach(w=>sb[w]=1); const sa={}; let inter=0;
      ta.forEach(w=>{if(!sa[w]){sa[w]=1;if(sb[w])inter++;}}); const uni=Object.keys(sa).length+Object.keys(sb).length-inter;
      return inter>=4 && inter/uni>=0.2; };
    for (let x=0; x<clusters.length; x++) for (let y=clusters.length-1; y>x; y--) {
      if (clusters[x].members.some(i=>clusters[y].members.some(j=>looseSim(toks[i],toks[j])))) {
        clusters[x].members = clusters[x].members.concat(clusters[y].members);
        clusters[x].cov = Object.keys(clusters[x].members.reduce((o,m)=>(o[recent[m].source]=1,o),{})).length;
        clusters.splice(y,1);
      }
    }
    clusters.sort((x,y)=> y.cov-x.cov || new Date(recent[y.members[0]].pubDate)-new Date(recent[x.members[0]].pubDate));
    const lite = a => ({id:a.id, title:a.title, link:a.link, source:a.source, pubDate:a.pubDate});
    const hot = clusters.slice(0, 8).map(c => {
      // Bài đại diện: ưu tiên bài có ảnh, rồi bài mới nhất
      const ms = c.members.map(m=>recent[m]);
      const rep = ms.find(a=>a.imageUrl) || ms[0];
      const seen = {}; seen[rep.source]=1;
      const others = ms.filter(a=>a!==rep && !seen[a.source] && (seen[a.source]=1)).map(lite);
      return Object.assign({}, rep, {_hot:c.cov, _otherSources:others});
    });
    const hotIds = {}; clusters.slice(0, 8).forEach(c=>c.members.forEach(m=>hotIds[recent[m].id]=1));
    // 2) Phần còn lại: mỗi nguồn tối đa n bài, XẾP XEN KẼ giữa các nguồn (vòng 1: bài mới nhất của mỗi nguồn, vòng 2: bài
    //    thứ hai…) — không còn cảnh xếp theo ABC khiến cùng 1 nguồn luôn đứng đầu, hay nguồn đăng nhiều chiếm cả màn hình.
    const bySource = {}, order = [];
    recent.forEach(a => {
      if (hotIds[a.id]) return;
      const s = a.source || '';
      if (!bySource[s]) { bySource[s] = []; order.push(s); } // order = nguồn có bài mới nhất đứng trước
      if (bySource[s].length < n) bySource[s].push(a);
    });
    const rest = [];
    for (let round=0; round<n; round++) order.forEach(s => { if (bySource[s][round]) rest.push(bySource[s][round]); });
    return {articles: hot.concat(rest), hotCount: hot.length, sourceCount: order.length, generatedAt: new Date().toISOString()};
  } catch(e) {
    Logger.log('getTopDigestBySource: '+e.message);
    logError('getTopDigestBySource',e.message);
    return {articles:[]};
  }
}
// Bỏ dấu tiếng Việt để so khớp tìm kiếm không phân biệt dấu — dùng chuẩn hoá NFD (tách ký tự gốc + dấu thành 2 phần
// riêng) rồi xoá phần dấu (dải Unicode Combining Diacritical Marks U+0300-U+036F). Xử lý riêng chữ "đ/Đ" vì đây là
// CHỮ CÁI RIÊNG trong bảng chữ cái tiếng Việt (không phải "d" + dấu gạch ngang), nên NFD không tách được.
function removeDiacritics(str) {
  return (str||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/g,'d').replace(/Đ/g,'D');
}
// Đồng bộ dữ liệu Feed về máy để lướt xem tức thì (không cần chờ server mỗi lần mở app) — CHỈ gồm metadata cần cho
// danh sách (không có nội dung đọc chi tiết, vốn đã có cơ chế cache riêng theo URL ở client, giữ nguyên không đổi).
// sinceTime rỗng -> đồng bộ ĐẦY ĐỦ (lần đầu, hoặc đồng bộ lại định kỳ để khớp đúng danh sách đã bị dọn theo giới
// hạn N tin — xem trimArticlesToLimit()). sinceTime có giá trị -> CHỈ trả bài mới hơn (đồng bộ tăng dần, nhẹ).
function syncArticlesForOffline(sinceTime) {
  try {
    const rows = loadArticleRows();
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    let filtered = rows.filter(r => !isArticleSpam(r, spamRegex, spamOv));
    if (sinceTime) {
      const cutoff = new Date(sinceTime).getTime();
      filtered = filtered.filter(r => new Date(r.fetchDate).getTime() > cutoff);
    }
    filtered.sort((a,b) => new Date(b.pubDate) - new Date(a.pubDate));
    const lite = filtered.map(r => ({
      id:r.id, title:r.title, link:r.link, source:r.source, topic:r.topic,
      topicLabel:r.topicLabel, pubDate:r.pubDate, fetchDate:r.fetchDate,
      imageUrl:r.imageUrl, description:r.description
    }));
    return { ok:true, articles:lite, syncTime:new Date().toISOString(), isFull:!sinceTime, totalOnServer:rows.length };
  } catch(e) { logError('syncArticlesForOffline', e.message); return { ok:false, error:e.message }; }
}
function getArticles(topic, search, page, ageDays, dateFrom, dateTo, prioritizeSource) {
  try {
    const rows = loadArticleRows();
    if (!rows.length) return emptyPage();

    // Loại bỏ bài bị xếp vào spam khỏi kết quả duyệt tin thông thường
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    let filtered = rows.filter(a => !isArticleSpam(a, spamRegex, spamOv));
    if (topic && topic !== 'all') filtered = filtered.filter(a => a.topic === topic);
    if (search && search.trim()) {
      // FIX: tìm kiếm không phân biệt dấu — bỏ dấu cả từ khoá lẫn nội dung trước khi so khớp, để gõ thiếu dấu
      // (thường gặp khi gõ nhanh trên di động, VD "gia" thay vì "giá") vẫn ra đúng kết quả.
      const q = removeDiacritics(search.toLowerCase());
      filtered = filtered.filter(a =>
        removeDiacritics(a.title.toLowerCase()).includes(q) ||
        removeDiacritics(a.description.toLowerCase()).includes(q) ||
        removeDiacritics(a.source.toLowerCase()).includes(q)
      );
    }

    filtered = applyDateFilter(filtered, ageDays, dateFrom, dateTo);

    // "Ưu tiên nguồn yêu thích" — TÙY CHỌN, mặc định TẮT để giữ nguyên thứ tự theo thời gian thuần tuý.
    // Khi bật: xếp theo (độ ưu tiên nguồn giảm dần, rồi mới đến thời gian mới nhất) thay vì chỉ theo thời gian.
    if (prioritizeSource) {
      const prioMap = getSourcePriorityMap();
      filtered.sort((a,b) => {
        const pa = prioMap[a.source]||0, pb = prioMap[b.source]||0;
        if (pb !== pa) return pb - pa;
        return new Date(b.pubDate) - new Date(a.pubDate);
      });
    } else {
      filtered.sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
    }
    const SIZE=20, p=Math.max(1,parseInt(page)||1);
    return {articles:filtered.slice((p-1)*SIZE,p*SIZE),total:filtered.length,page:p,pageSize:SIZE};
  } catch(e) {
    Logger.log('getArticles: '+e.message);
    return emptyPage();
  }
}

// Trả về DANH SÁCH ID (nhẹ, không kèm nội dung) của mọi bài khớp bộ lọc hiện tại —
// dùng cho nút "Đánh dấu tất cả đã đọc" ở client (đọc/chưa đọc lưu local nên chỉ cần ID).
function getArticleIdsForFilter(topic, ageDays, dateFrom, dateTo) {
  try {
    const rows = loadArticleRows();
    if (!rows.length) return [];
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    let filtered = rows.filter(a => !isArticleSpam(a, spamRegex, spamOv));
    if (topic && topic !== 'all' && topic !== '__unread__') filtered = filtered.filter(a => a.topic === topic);
    filtered = applyDateFilter(filtered, ageDays, dateFrom, dateTo);
    return filtered.map(a => a.id);
  } catch(e) {
    Logger.log('getArticleIdsForFilter: '+e.message);
    return [];
  }
}

// ============================================================
// getStats — FIX: tái dùng cache đã có từ getArticles thay vì
// tự đọc lại toàn bộ sheet lần nữa (tránh double full-scan mỗi lần tải feed)
// ============================================================
function getStats(ageDays, dateFrom, dateTo) {
  try {
    const hasDateFilter=!!(ageDays||dateFrom||dateTo);
    // Chỉ cache trường hợp KHÔNG lọc ngày (giữ đúng khoá 'stats_v3' cũ) — trường hợp có lọc ngày tính trực tiếp mỗi
    // lần (vẫn nhanh vì rows đã có sẵn trong cache riêng), tránh phức tạp hoá việc xoá cache theo nhiều khoá động.
    if(!hasDateFilter){
      const cachedStats = CacheService.getScriptCache().get('stats_v3');
      if (cachedStats) return JSON.parse(cachedStats);
    }

    // Ưu tiên dùng lại rows đã cache (được getArticles() nạp) — tránh đọc sheet 2 lần
    let rows = getCachedRows();
    let lastFetchDate = null;
    if (!rows) {
      const sheet = safeGetSheet(SHEET_ARTICLES);
      if (!sheet) return emptyStats();
      const raw = sheet.getDataRange().getValues();
      if (raw.length<=1) return emptyStats();
      const headers = raw[0];
      rows = raw.slice(1).map(r => {
        const o = {};
        headers.forEach((h,i) => o[h] = r[i]!=null ? r[i].toString() : '');
        return o;
      });
      setCachedRows(rows);
    }

    // FIX: lọc bỏ bài spam TRƯỚC khi đếm — trước đây getStats() đếm toàn bộ dòng kể cả bài spam, trong khi
    // getArticles() (nguồn số liệu hiển thị ở tiêu đề feed) đã lọc bỏ spam từ trước, khiến số trên dropdown chủ đề
    // và số trên tiêu đề feed không khớp nhau (VD: "Tất cả (6353)" nhưng "TẤT CẢ — 5403 BÀI"), gây khó hiểu.
    const spamKw=getSpamKeywordsCached(),spamOv=getSpamOverridesCached();
    const spamRegex=buildSpamRegex(spamKw);
    rows=rows.filter(r=>!isArticleSpam(r,spamRegex,spamOv));
    // FIX: áp dụng ĐÚNG bộ lọc ngày mà client đang chọn — trước đây getStats() luôn đếm TOÀN THỜI GIAN bất kể
    // client đang lọc "Hôm nay"/khoảng ngày nào, khiến số trên dropdown chủ đề (VD 240) lệch với số trên tiêu đề
    // feed (VD 145, đã áp bộ lọc ngày) dù đang xem cùng 1 lúc.
    if(hasDateFilter)rows=applyDateFilter(rows,ageDays,dateFrom,dateTo);

    const byTopic={};
    rows.forEach(r=>{
      const t=(r.topic||'')+'', l=(r.topicLabel||'')+'';
      if(!t)return;
      if(!byTopic[t])byTopic[t]={count:0,label:l||t};
      byTopic[t].count++;
      if(!lastFetchDate || r.fetchDate > lastFetchDate) lastFetchDate = r.fetchDate;
    });
    const result={total:rows.length,byTopic,lastFetch:lastFetchDate||null};
    if(!hasDateFilter){try{CacheService.getScriptCache().put('stats_v3',JSON.stringify(result),CACHE_TTL_SEC);}catch(e){}}
    return result;
  } catch(e){return emptyStats();}
}

function getTopics() {
  try {
    const seen={},result=[];
    getSources().forEach(s=>{if(!seen[s.topic]){seen[s.topic]=true;result.push({topic:s.topic,label:s.topicLabel});}});
    return result;
  } catch(e){return[];}
}

// ============================================================
// AppSettings — Gemini AI
// ============================================================
function getAppSettings() {
  try {
    const sheet=safeGetSheet(SHEET_SETTINGS);
    if(!sheet)return{};
    const raw=sheet.getDataRange().getValues();
    const s={};
    // FIX: bỏ qua dòng 0 (tiêu đề 'key'/'value'/'description') — trước đây đọc luôn cả dòng này thành 1 thiết lập
    // giả (s['key']='value'), lệch với saveAppSetting_() vốn đã bắt đầu từ i=1 để bỏ qua header.
    for(let i=1;i<raw.length;i++){const r=raw[i];if(r[0])s[r[0]+'']=(r[1]!=null?r[1]+'':'');}
    // API key giờ nằm trong Script Properties — chỉ báo về client là "đã đặt" hay chưa, không bao giờ trả key thật
    SECRET_KEYS.forEach(k=>{delete s[k];});
    if(getSecret_('geminiApiKey'))s.geminiApiKeySet='true';
    if(getSecret_('deeplApiKey'))s.deeplApiKeySet='true';
    Object.keys(s).forEach(k=>{if(k.indexOf('geminiUsed_')===0)delete s[k];}); // bộ đếm cũ, không cần gửi về client
    return s;
  } catch(e){return{};}
}

// Xoá bớt bài CŨ NHẤT khi tổng số bài vượt quá `limit` — giữ lại đúng N bài mới nhất theo pubDate.
// Bảo vệ bài đã trích dẫn (Highlights), không xoá nhầm bài đang được tham chiếu.
// ════ Bảo trì sheet Articles TRONG BỘ NHỚ ════
// Trước đây mỗi lượt lấy tin đọc lại toàn bộ sheet ~6 lần (getExistingLinks, getExistingTitleKeys, cleanOldArticles,
// cleanSpamArticles, trimArticlesToLimit, làm nóng cache) và xoá từng dòng bằng deleteRow() trong vòng lặp (rất chậm).
// Giờ: đọc 1 lần → lọc/sắp xếp trong bộ nhớ → ghi lại 1 lần.
function normalizeArticleRow_(r){
  const a=[];
  for(let i=0;i<ARTICLE_HEADERS.length;i++)a.push(r[i]==null?'':r[i]);
  a[7]=toIsoDate_(a[7])||toIsoDate_(a[8])||new Date().toISOString();
  a[8]=toIsoDate_(a[8])||a[7];
  for(let i=0;i<a.length;i++)if(typeof a[i]!=='string')a[i]=a[i]+'';
  return a;
}
function readArticleRows_(sheet){
  const raw=sheet.getDataRange().getValues();
  return raw.slice(1).filter(r=>(r[0]+'').trim()!=='').map(normalizeArticleRow_);
}
function writeArticleRows_(sheet,rows){
  const ncol=ARTICLE_HEADERS.length;
  const lastRow=sheet.getLastRow();
  if(rows.length)sheet.getRange(2,8,rows.length,2).setNumberFormat('@'); // giữ ngày ISO dạng văn bản, Sheets không tự đổi kiểu
  const data=[ARTICLE_HEADERS].concat(rows);
  sheet.getRange(1,1,data.length,ncol).setValues(data);
  if(lastRow>data.length)sheet.getRange(data.length+1,1,lastRow-data.length,ncol).clearContent();
}
// opts: {maxKeep, keepDays, spamDays} — mọi tham số đều tuỳ chọn. Bài đã trích dẫn (Highlights) luôn được giữ.
function maintainArticleRows_(rows,opts){
  opts=opts||{};
  const protectedIds=getHighlightedArticleIds();
  const now=Date.now();
  const oldCutoff=opts.keepDays?now-opts.keepDays*86400000:-Infinity;
  const spamCutoff=opts.spamDays?now-opts.spamDays*86400000:-Infinity;
  let spamRegex=null,spamOv=null;
  if(opts.spamDays){spamRegex=buildSpamRegex(getSpamKeywordsCached());spamOv=getSpamOverridesCached();}
  const isProt=r=>protectedIds.has(r[0])||protectedIds.has(r[2]);
  let removedOld=0,removedSpam=0,removedInvalid=0;
  let kept=rows.filter(r=>{
    if(isProt(r))return true;
    if(!(r[1]||'').trim()){removedInvalid++;return false;}
    const fetched=new Date(r[8]).getTime();
    if(fetched<oldCutoff){removedOld++;return false;}
    if(spamRegex||spamOv){
      if(fetched<spamCutoff&&isArticleSpam({id:r[0],title:r[1],description:r[3]},spamRegex,spamOv)){removedSpam++;return false;}
    }
    return true;
  });
  kept.sort((a,b)=>new Date(b[7])-new Date(a[7])); // mới nhất trước — xem trực tiếp trong Sheet cũng dễ
  let removedTrim=0;
  const maxKeep=parseInt(opts.maxKeep)||0;
  if(maxKeep>0&&kept.length>maxKeep){
    const out=[];
    kept.forEach((r,i)=>{if(i<maxKeep||isProt(r))out.push(r);else removedTrim++;});
    kept=out;
  }
  return{rows:kept,removedOld,removedSpam,removedTrim,removedInvalid,deleted:rows.length-kept.length};
}
function refreshArticleCache_(rows){
  try{setCachedRows(rowsToObjects(rows));}catch(e){clearCachedRows();}
  try{CacheService.getScriptCache().removeAll(['stats_v3','trending_v2']);}catch(e){}
}
// Xoá bớt bài CŨ NHẤT khi tổng số bài vượt quá `limit` — giữ lại đúng N bài mới nhất theo pubDate (bảo vệ bài đã trích dẫn).
function trimArticlesToLimit(limit){
  limit=parseInt(limit)||0;
  if(!limit)return{deleted:0};
  const sheet=safeGetSheet(SHEET_ARTICLES);
  if(!sheet)return{deleted:0};
  const rows=readArticleRows_(sheet);
  if(rows.length<=limit)return{deleted:0};
  const res=maintainArticleRows_(rows,{maxKeep:limit});
  if(res.deleted>0){writeArticleRows_(sheet,res.rows);refreshArticleCache_(res.rows);}
  return{deleted:res.deleted};
}
// Gọi từ client khi người dùng đổi thiết lập "Giữ tối đa N tin" trong Cài đặt — lưu thiết lập + trim NGAY LẬP TỨC
// (không đợi tới lần fetch kế tiếp), làm nóng lại cache, trả về số lượng mới để client cập nhật hiển thị ngay.
function updateMaxArticlesLimit_(limit){
  try{
    saveAppSetting_('maxArticlesKeep',limit+'');
    return withArticlesLock_(()=>{
      const result=trimArticlesToLimit(limit);
      const sheet=safeGetSheet(SHEET_ARTICLES);
      const newTotal=sheet?Math.max(0,sheet.getLastRow()-1):0;
      return{ok:true,deleted:result.deleted,newTotal:newTotal};
    });
  }catch(e){return{ok:false,error:e.message};}
}
function saveAppSetting_(key,value) {
  try {
    // API key → Script Properties, không ghi vào Sheet (Sheet đang chia sẻ công khai qua link)
    if(isSecretKey_(key)){
      migrateSecretsFromSheet_();
      const v=(value==null?'':value+'').trim();
      const props=PropertiesService.getScriptProperties();
      if(v)props.setProperty(key,v);else props.deleteProperty(key);
      return{ok:true};
    }
    // Tiến độ đọc: chỉ giữ 50 bài cập nhật gần nhất — tránh ô JSON phình dần tới giới hạn 50.000 ký tự/ô
    if(key==='readingProgress'){
      try{
        const obj=JSON.parse(value||'{}');
        const keys=Object.keys(obj).sort((a,b)=>new Date((obj[b]||{}).updatedAt||0)-new Date((obj[a]||{}).updatedAt||0));
        const kept={};keys.slice(0,50).forEach(k=>kept[k]=obj[k]);
        value=JSON.stringify(kept);
      }catch(e){}
    }
    ensureSheets_();
    const sheet=ss_().getSheetByName(SHEET_SETTINGS);
    const raw=sheet.getDataRange().getValues();
    // Tìm row đã có key này
    for(let i=1;i<raw.length;i++){
      if(raw[i][0]+''===key+''){
        sheet.getRange(i+1,2).setValue(value);
        Logger.log('AppSetting updated: '+key);
        return{ok:true};
      }
    }
    // Chưa có → thêm row mới
    sheet.appendRow([key,value,'']);
    Logger.log('AppSetting added: '+key);
    return{ok:true};
  }catch(e){
    Logger.log('saveAppSetting error: '+e.message);
    return{ok:false,error:e.message};
  }
}

// ============================================================
// AI: Tóm tắt bằng Gemini
// ============================================================
// Gọi DeepL để dịch — PHẢI chạy ở SERVER (UrlFetchApp) vì DeepL chặn CORS, không gọi thẳng được từ trình duyệt như
// Google/MyMemory. Client gọi hàm này qua google.script.run thay vì fetch() trực tiếp.
function translateWithDeepL_(text){
  try{
    const apiKey=getSecret_('deeplApiKey');
    if(!apiKey)return{ok:false,error:'Chưa cấu hình DeepL API key trong Cài đặt'};
    // Key Free luôn có hậu tố ":fx" — trỏ đúng endpoint free, khác với endpoint trả phí (api.deepl.com)
    const isFree=apiKey.endsWith(':fx');
    const url=(isFree?'https://api-free.deepl.com':'https://api.deepl.com')+'/v2/translate';
    const resp=UrlFetchApp.fetch(url,{
      method:'post',
      contentType:'application/x-www-form-urlencoded',
      headers:{'Authorization':'DeepL-Auth-Key '+apiKey},
      payload:{text:text,target_lang:'VI'},
      muteHttpExceptions:true
    });
    const code=resp.getResponseCode();
    if(code!==200){
      const msg='DeepL lỗi HTTP '+code+': '+resp.getContentText().slice(0,200);
      logError('translateWithDeepL',msg);
      return{ok:false,error:msg};
    }
    const data=JSON.parse(resp.getContentText());
    const translated=data?.translations?.[0]?.text||'';
    if(!translated)return{ok:false,error:'DeepL không trả về kết quả'};
    return{ok:true,text:translated};
  }catch(e){logError('translateWithDeepL',e.message);return{ok:false,error:e.message};}
}
// Bản getAppSettings() công khai đã ẩn geminiApiKey/deeplApiKey (không trả về client) — cần bản RAW (giữ nguyên
// key thật) riêng cho các hàm gọi API server-side như trên, không lộ ra ngoài function này.
function getAppSettings_raw(){
  try{
    const sheet=safeGetSheet(SHEET_SETTINGS);
    const s={};
    if(sheet){
      const raw=sheet.getDataRange().getValues();
      for(let i=1;i<raw.length;i++){const r=raw[i];if(r[0])s[r[0]+'']=(r[1]!=null?r[1]+'':'');}
    }
    SECRET_KEYS.forEach(k=>{s[k]=getSecret_(k);});
    return s;
  }catch(e){return{};}
}
const GEMINI_DEFAULT_MODEL='gemini-2.5-flash';
function summarizeWithGemini_(content) {
  try {
    const cfg=getAppSettings_raw();
    const apiKey=cfg.geminiApiKey||'';
    let model=(cfg.geminiModel||'').trim()||GEMINI_DEFAULT_MODEL;
    // Dòng gemini-1.x / gemini-pro đã bị Google ngừng — tự chuyển sang model hiện hành thay vì báo lỗi khó hiểu
    if(/^gemini-(1\.|pro)/i.test(model))model=GEMINI_DEFAULT_MODEL;
    const maxDay=parseInt(cfg.geminiDailyLimit)||50;
    const maxWords=parseInt(cfg.geminiMaxLength)||200;

    if(!apiKey)return{ok:false,error:'Chưa nhập Gemini API Key trong Cài đặt → AI'};

    // Bộ đếm lượt dùng theo NGÀY GIỜ VN, lưu trong Script Properties (trước đây mỗi ngày thêm 1 dòng vào sheet, không bao giờ xoá)
    const props=PropertiesService.getScriptProperties();
    const usedKey='geminiUsed_'+todayVN_();
    const used=parseInt(props.getProperty(usedKey)||'0');
    if(used>=maxDay)return{ok:false,error:'Đã đạt giới hạn '+maxDay+' lần/ngày. Đặt lại giới hạn trong Cài đặt.'};

    const text=(content||'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim().substring(0,8000);
    if(text.length<100)return{ok:false,error:'Nội dung quá ngắn để tóm tắt'};

    const prompt='Tóm tắt bài báo sau bằng tiếng Việt, khoảng '+maxWords+' từ, dùng các điểm bullet (•):\n\n'+text;
    const genCfg={maxOutputTokens:1024,temperature:0.2};
    // Model 2.5 mặc định "suy nghĩ" trước khi trả lời và tính phần đó vào maxOutputTokens — tắt đi cho tóm tắt nhanh, không bị cụt
    if(/2\.5/.test(model))genCfg.thinkingConfig={thinkingBudget:0};

    const resp=UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',
      {method:'post',muteHttpExceptions:true,contentType:'application/json',
       headers:{'x-goog-api-key':apiKey}, // key gửi qua header, không nằm trên URL (tránh lộ trong log)
       payload:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:genCfg})}
    );

    if(resp.getResponseCode()!==200){
      let msg='API lỗi '+resp.getResponseCode();
      try{const err=JSON.parse(resp.getContentText());msg=err?.error?.message||msg;}catch(e){}
      logError('summarizeWithGemini',msg);
      return{ok:false,error:msg};
    }

    const result=JSON.parse(resp.getContentText());
    const summary=(result?.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('').trim();
    if(!summary)return{ok:false,error:'AI không trả về kết quả'};

    props.setProperty(usedKey,(used+1).toString());
    // Dọn bộ đếm của các ngày cũ
    try{Object.keys(props.getProperties()).forEach(k=>{if(k.indexOf('geminiUsed_')===0&&k!==usedKey)props.deleteProperty(k);});}catch(e){}
    return{ok:true,summary,usedToday:used+1,limitDay:maxDay,model:model};
  }catch(e){logError('summarizeWithGemini',e.message);return{ok:false,error:e.message};}
}

// ============================================================
// fetchArticleContent — cải thiện UA + retry
// ============================================================
// ════ Học lọc rác theo từng nguồn (domain) — người dùng đánh dấu đoạn thừa khi đọc, lần fetch sau tự động lọc bỏ ════
function getDomainFromUrl(url){
  try{
    const m=(url||'').match(/^https?:\/\/(?:www\.)?([^\/]+)/i);
    return m?m[1].toLowerCase():'';
  }catch(e){return '';}
}
function escapeRegExpLiteral(s){
  return (s||'').replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
}
function invalidateSourceNoiseCache(){
  try{CacheService.getScriptCache().remove('src_noise_v1');}catch(e){}
  // Đổi "phiên bản" bộ lọc rác → mọi nội dung bài đã cache phía server tự hết hiệu lực, lần đọc sau áp bộ lọc mới
  try{const p=PropertiesService.getScriptProperties();p.setProperty('srcNoiseVer',String((parseInt(p.getProperty('srcNoiseVer')||'0')||0)+1));}catch(e){}
}
const ARTICLE_CACHE_TTL_SEC=6*3600;
function articleCacheKey_(url){
  const ver=PropertiesService.getScriptProperties().getProperty('srcNoiseVer')||'0';
  const h=Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,url,Utilities.Charset.UTF_8));
  return 'art_'+ver+'_'+h;
}
function getCachedArticle_(url){
  try{const c=CacheService.getScriptCache().get(articleCacheKey_(url));return c?JSON.parse(c):null;}catch(e){return null;}
}
function putCachedArticle_(url,result){
  try{
    const json=JSON.stringify(result);
    if(json.length<95000)CacheService.getScriptCache().put(articleCacheKey_(url),json,ARTICLE_CACHE_TTL_SEC);
  }catch(e){}
}
function getSourceNoisePatterns(){
  try{
    const cached=CacheService.getScriptCache().get('src_noise_v1');
    if(cached)return JSON.parse(cached);
    const sheet=safeGetSheet(SHEET_SOURCE_NOISE);
    let map={};
    if(sheet){
      const raw=sheet.getDataRange().getValues();
      raw.slice(1).forEach(r=>{
        const domain=(r[0]+'').trim(), pat=(r[1]+'').trim();
        if(!domain||!pat)return;
        if(!map[domain])map[domain]=[];
        map[domain].push(pat);
      });
    }
    try{CacheService.getScriptCache().put('src_noise_v1',JSON.stringify(map),1800);}catch(e){}
    return map;
  }catch(e){return{};}
}
// Gọi từ app khi người dùng bôi đen 1 đoạn (text/tên tác giả/widget lặp lại...) và chọn "Đánh dấu là rác" trong bài đọc.
// Lưu theo DOMAIN (không phải tên nguồn hiển thị) vì domain ổn định hơn — 1 domain có thể có nhiều tên nguồn khác nhau trong Config.
function addSourceNoisePattern_(articleUrl,text,isImage){
  try{
    const domain=getDomainFromUrl(articleUrl);
    text=(text||'').trim();
    if(!domain)return{ok:false,error:'Không xác định được nguồn từ URL'};
    if(!isImage&&text.length<3)return{ok:false,error:'Đoạn chọn quá ngắn, dễ lọc nhầm nội dung thật'};
    if(!text)return{ok:false,error:'Thiếu nội dung'};
    if(!isImage&&text.length>400)text=text.substring(0,400); // giới hạn hợp lý, tránh lỡ chọn nguyên bài — khớp với giới hạn phía client
    const pattern=isImage?('img:'+text):text; // ảnh lưu kèm tiền tố img: để phân biệt với lọc theo văn bản
    const sheet=safeGetSheet(SHEET_SOURCE_NOISE);
    if(!sheet)return{ok:false,error:'Không tìm thấy sheet SourceNoise'};
    const raw=sheet.getDataRange().getValues();
    for(let i=1;i<raw.length;i++){
      if((raw[i][0]+'')===domain&&(raw[i][1]+'')===pattern)return{ok:true,duplicate:true};
    }
    sheet.appendRow([domain,pattern,new Date().toISOString()]);
    invalidateSourceNoiseCache();
    Logger.log('🧹 Đã ghi nhớ '+(isImage?'ảnh':'đoạn')+' rác cho '+domain+': '+pattern.substring(0,80));
    return{ok:true,domain:domain};
  }catch(e){
    return{ok:false,error:e.message};
  }
}
// Danh sách đầy đủ các mẫu "rác" đã đánh dấu — dùng để hiển thị/sửa/xoá trong Cài đặt (giống quản lý từ khoá spam)
function getSourceNoiseList(){
  try{
    const sheet=safeGetSheet(SHEET_SOURCE_NOISE);
    if(!sheet)return[];
    const raw=sheet.getDataRange().getValues();
    if(raw.length<=1)return[];
    return raw.slice(1).map((r,i)=>({row:i+2,domain:r[0]+'',pattern:r[1]+'',addedAt:r[2]+'',isImage:(r[1]+'').indexOf('img:')===0}));
  }catch(e){return[];}
}
function updateSourceNoisePattern_(row,pattern){
  try{
    pattern=(pattern||'').trim();
    if(!pattern)return{ok:false,error:'Nội dung không được để trống'};
    if(pattern.length>400)pattern=pattern.substring(0,400);
    safeGetSheet(SHEET_SOURCE_NOISE).getRange(row,2).setValue(pattern);
    invalidateSourceNoiseCache();
    return{ok:true};
  }catch(e){return{ok:false,error:e.message};}
}
function deleteSourceNoiseByDomain_(domain){
  try{
    domain=(domain||'').trim();
    if(!domain)return{ok:false,error:'Thiếu domain'};
    const sheet=safeGetSheet(SHEET_SOURCE_NOISE);
    if(!sheet)return{ok:false,error:'Không tìm thấy sheet SourceNoise'};
    const raw=sheet.getDataRange().getValues();
    let deleted=0;
    // Xoá từ dưới lên để không lệch chỉ số dòng khi deleteRow() làm dịch các dòng phía sau lên trên.
    for(let i=raw.length-1;i>=1;i--){
      if((raw[i][0]+'').trim()===domain){sheet.deleteRow(i+1);deleted++;}
    }
    invalidateSourceNoiseCache();
    return{ok:true,deleted:deleted};
  }catch(e){return{ok:false,error:e.message};}
}
function deleteSourceNoisePattern_(row){
  try{
    safeGetSheet(SHEET_SOURCE_NOISE).deleteRow(row);
    invalidateSourceNoiseCache();
    return{ok:true};
  }catch(e){return{ok:false,error:e.message};}
}
function fetchArticleContent(url) {
  // Cache phía server 6 giờ theo URL — trước đây mỗi lần mở bài đều tải + phân tích lại trang gốc (~5 giây)
  const cached=getCachedArticle_(url);
  if(cached)return cached;
  const result=fetchArticleContentUncached_(url);
  if(result&&result.success)putCachedArticle_(url,result);
  return result;
}
// Tải trước nội dung tối đa 6 bài (song song bằng fetchAll) — gọi ngầm từ client sau khi hiện Top tin, để lúc bấm vào
// bài là mở ngay lập tức từ bộ nhớ máy thay vì chờ server tải trang gốc.
function prefetchArticles_(urls){
  const out={};
  try{
    urls=(urls||[]).filter(u=>/^https?:\/\//i.test(u||'')).slice(0,6);
    const need=[];
    urls.forEach(u=>{const c=getCachedArticle_(u);if(c)out[u]=c;else need.push(u);});
    if(!need.length)return out;
    const mobileUA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    let responses=[];
    try{
      responses=UrlFetchApp.fetchAll(need.map(u=>({url:u,muteHttpExceptions:true,followRedirects:true,
        headers:{'User-Agent':mobileUA,'Accept':'text/html,application/xhtml+xml,*/*;q=0.8','Accept-Language':'vi-VN,vi;q=0.9,en;q=0.8'}})));
    }catch(e){return out;} // lỗi mạng hàng loạt — bỏ qua, người dùng vẫn mở bài bình thường
    responses.forEach((res,i)=>{
      const u=need[i];
      try{
        if(res.getResponseCode()!==200)return;
        const html=res.getContentText('UTF-8');
        const title=extractTitle(html);
        const content=extractContent(html,u,title);
        if(content.replace(/<[^>]+>/g,'').trim().length<300)return; // quá ngắn — để lần mở thật tự thử lại bằng UA desktop
        const r={success:true,title,content,url:u};
        putCachedArticle_(u,r);out[u]=r;
      }catch(e){}
    });
  }catch(e){logError('prefetchArticles',e.message);}
  return out;
}
function fetchArticleContentUncached_(url) {
  try {
    const mobileUA='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    const desktopUA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

    function tryFetch(ua) {
      return UrlFetchApp.fetch(url,{
        muteHttpExceptions:true,followRedirects:true,
        headers:{'User-Agent':ua,'Accept':'text/html,application/xhtml+xml,*/*;q=0.8',
                 'Accept-Language':'vi-VN,vi;q=0.9,en;q=0.8','Cache-Control':'no-cache'}
      });
    }

    let res=tryFetch(mobileUA);
    let html='';
    if(res.getResponseCode()===200){
      html=res.getContentText('UTF-8');
    } else {
      res=tryFetch(desktopUA);
      if(res.getResponseCode()!==200)return{success:false,error:'HTTP '+res.getResponseCode(),url};
      html=res.getContentText('UTF-8');
    }

    const title=extractTitle(html);
    let content=extractContent(html,url,title);
    const textLen=content.replace(/<[^>]+>/g,'').trim().length;

    // Retry với desktop UA nếu content quá ngắn
    if(textLen<300){
      const res2=tryFetch(desktopUA);
      if(res2.getResponseCode()===200){
        const html2=res2.getContentText('UTF-8');
        const content2=extractContent(html2,url,title);
        if(content2.replace(/<[^>]+>/g,'').trim().length>textLen) content=content2;
      }
    }

    return{success:true,title,content,url};
  }catch(e){return{success:false,error:e.message,url};}
}

// ============================================================
// Sức khoẻ nguồn — theo dõi lần fetch gần nhất/lỗi gần nhất/số lỗi liên tiếp cho mỗi nguồn RSS
// ============================================================
const SOURCE_HEALTH_PROP_KEY = 'sourceHealthV1';
function _loadSourceHealthMap(){
  try{const raw=PropertiesService.getScriptProperties().getProperty(SOURCE_HEALTH_PROP_KEY);return raw?JSON.parse(raw):{};}catch(e){return{};}
}
function _saveSourceHealthMap(map){
  try{PropertiesService.getScriptProperties().setProperty(SOURCE_HEALTH_PROP_KEY,JSON.stringify(map));}catch(e){Logger.log('saveSourceHealthMap: '+e.message);}
}
// Ghi lại kết quả 1 lần fetch cho 1 nguồn — gọi ngay sau mỗi lần fetchRSS() thành công/thất bại trong fetchAndStoreNews()
function recordSourceHealth(sourceName, ok, errorMsg, itemCount){
  const map=_loadSourceHealthMap();
  setSourceHealth_(map,sourceName,ok,errorMsg,itemCount);
  _saveSourceHealthMap(map);
}
function setSourceHealth_(map, sourceName, ok, errorMsg, itemCount){
  const prev=map[sourceName]||{};
  const now=new Date().toISOString();
  map[sourceName]={
    lastFetchAt: now,
    lastOk: !!ok,
    lastError: ok?'':(errorMsg||''),
    lastSuccessAt: ok?now:(prev.lastSuccessAt||''),
    consecutiveErrors: ok?0:((prev.consecutiveErrors||0)+1),
    lastItemCount: ok?(itemCount||0):(prev.lastItemCount||0)
  };
}
// Trả về sức khoẻ của TẤT CẢ nguồn đang cấu hình (kể cả nguồn chưa từng fetch lần nào — hiển thị "Chưa có dữ liệu")
function getSourceHealth(){
  try{
    const map=_loadSourceHealthMap();
    const sources=getSources();
    return sources.map(s=>({
      name:s.name,
      url:s.url,
      health: map[s.name]||null
    }));
  }catch(e){Logger.log('getSourceHealth: '+e.message);return[];}
}

// ============================================================
// Source manager
// ============================================================
function getSourceList(){try{const sheet=safeGetSheet(SHEET_CONFIG);if(!sheet)return getDefaultSources().map((s,i)=>({...s,row:i+2,active:true,priority:0}));const raw=sheet.getDataRange().getValues();if(raw.length<=1)return[];return raw.slice(1).map((r,i)=>({name:r[0]+'',url:r[1]+'',topic:r[2]+'',topicLabel:r[3]+'',active:r[4]===true||r[4]==='TRUE'||r[4]==='true'||r[4]===1,priority:parseInt(r[5])||0,row:i+2}));}catch(e){return[];}}
function addSource_(n,u,t,l,p){try{const s=safeGetSheet(SHEET_CONFIG);if(!s)return{ok:false};s.appendRow([n,u,t,l||t,true,parseInt(p)||0]);s.getRange(s.getLastRow(),5).insertCheckboxes();invalidateCache();return{ok:true};}catch(e){return{ok:false,error:e.message};}}
function toggleSource_(r,a){try{safeGetSheet(SHEET_CONFIG).getRange(r,5).setValue(a);invalidateCache();return{ok:true};}catch(e){return{ok:false};}}
function deleteSource_(r){try{safeGetSheet(SHEET_CONFIG).deleteRow(r);invalidateCache();return{ok:true};}catch(e){return{ok:false};}}
// Độ ưu tiên hiển thị theo nguồn (số càng lớn càng được ưu tiên) — dùng khi bật "Ưu tiên nguồn yêu thích" ở bộ lọc
function updateSourcePriority_(row,priority){try{safeGetSheet(SHEET_CONFIG).getRange(row,6).setValue(parseInt(priority)||0);invalidateSourcePriorityCache();return{ok:true};}catch(e){return{ok:false,error:e.message};}}
// Sửa trực tiếp tên/URL/chủ đề của 1 nguồn RSS đã có — giống thao tác sửa từ khoá spam
function updateSource_(row,name,url,topic){
  try{
    const sheet=safeGetSheet(SHEET_CONFIG);
    if(!sheet)return{ok:false,error:'Không tìm thấy sheet Config'};
    if(name!==undefined&&name!==null)sheet.getRange(row,1).setValue(name);
    if(url!==undefined&&url!==null){
      if(url&&!/^https?:\/\//i.test(url))return{ok:false,error:'URL phải bắt đầu bằng http(s)'};
      sheet.getRange(row,2).setValue(url);
    }
    if(topic){
      const labels={congnghe:'🖥️ Công Nghệ',taichinh:'💰 Tài Chính',tonghop:'🌍 Tổng Hợp'};
      sheet.getRange(row,3).setValue(topic);
      sheet.getRange(row,4).setValue(labels[topic]||topic);
    }
    invalidateCache();
    return{ok:true};
  }catch(e){return{ok:false,error:e.message};}
}
function invalidateSourcePriorityCache(){try{CacheService.getScriptCache().remove('src_priority');}catch(e){}}
function getSourcePriorityMap(){
  try{
    const cached=CacheService.getScriptCache().get('src_priority');
    if(cached)return JSON.parse(cached);
    const sheet=safeGetSheet(SHEET_CONFIG);
    let map={};
    if(sheet){
      const raw=sheet.getDataRange().getValues();
      raw.slice(1).forEach(r=>{ if(r[0])map[r[0]+'']=parseInt(r[5])||0; });
    }
    try{CacheService.getScriptCache().put('src_priority',JSON.stringify(map),300);}catch(e){}
    return map;
  }catch(e){return{};}
}

// ============================================================
// Fetch & Trigger
// ============================================================
// Dọn dẹp 1 LẦN các bài đã lỡ lưu với tiêu đề rỗng (dữ liệu lỗi từ trước khi có validation trong
// fetchAndStoreNews()) — chạy tay từ Apps Script editor khi cần (menu Run -> chọn cleanupInvalidArticles).
function cleanupInvalidArticles_(){
  const sheet=safeGetSheet(SHEET_ARTICLES);
  if(!sheet)return;
  const raw=sheet.getDataRange().getValues();
  let deleted=0;
  for(let i=raw.length-1;i>=1;i--){
    const title=(raw[i][1]+'').trim();
    if(!title){sheet.deleteRow(i+1);deleted++;}
  }
  Logger.log('🧹 Đã xoá '+deleted+' bài có tiêu đề rỗng');
  return deleted;
}
function fetchAndStoreNews(){
  // Khoá: không cho 2 lượt lấy tin (hoặc lấy tin + thao tác xoá từ app) cùng ghi lại sheet Articles một lúc
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(30000)){Logger.log('⏭️ Bỏ qua lượt này — đang có tiến trình khác cập nhật sheet');return;}
  try{fetchAndStoreNewsLocked_();}
  catch(e){logError('fetchAndStoreNews',e.message);throw e;}
  finally{lock.releaseLock();}
}
// Khoá tiêu đề KHÔNG kèm tên nguồn (bỏ dấu, bỏ ký tự đặc biệt) — chỉ dùng cho tiêu đề đủ dài để tránh gộp nhầm
function globalTitleKey_(t){
  const k=stripDiacritics((t||'').toLowerCase()).replace(/[^a-z0-9]+/g,' ').trim();
  return k.length>=25?k:'';
}
function fetchAndStoreNewsLocked_(){
  setupSheets_();
  PropertiesService.getScriptProperties().setProperty('sheetsSetupVersion',SHEETS_SETUP_VERSION);
  migrateDataV1_();
  addExtraSourcesV2_();
  const sheet=safeGetSheet(SHEET_ARTICLES);
  const startMs=Date.now();
  // ĐỌC SHEET 1 LẦN DUY NHẤT
  const existingRows=readArticleRows_(sheet).map(remapArticleRowV1_);
  const existing=new Set(),existingTitles=new Set();
  existingRows.forEach(r=>{if(r[2])existing.add(r[2]);if(r[1]&&r[4])existingTitles.add(normTitleKey(r[4],r[1]));});
  const existingGlobal=new Set();
  existingRows.forEach(r=>{const g=globalTitleKey_(r[1]);if(g)existingGlobal.add(g);});
  const allSources=getSources();
  // Xoay vòng điểm bắt đầu (round-robin) để nếu chạm giới hạn thời gian thì các nguồn cuối danh sách không bị bỏ lỡ mãi
  const props=PropertiesService.getScriptProperties();
  let startIdx=parseInt(props.getProperty('fetchRotateIdx')||'0',10);
  if(!(startIdx>=0)||startIdx>=allSources.length)startIdx=0;
  const sources=allSources.slice(startIdx).concat(allSources.slice(0,startIdx));
  const TIME_BUDGET_MS=4*60*1000; // dưới ngưỡng cứng 6 phút, chừa thời gian cho bước bảo trì + ghi sheet
  const health=_loadSourceHealthMap();
  const newRows=[];
  let processed=0,stoppedEarly=false;
  const nowIso=new Date().toISOString();
  // Tải RSS SONG SONG theo lô 8 nguồn (UrlFetchApp.fetchAll) thay vì lần lượt từng nguồn
  const BATCH=8;
  for(let b=0;b<sources.length;b+=BATCH){
    if(Date.now()-startMs>TIME_BUDGET_MS){stoppedEarly=true;break;}
    const batch=sources.slice(b,b+BATCH);
    const results=fetchRSSBatch_(batch.map(x=>x.url));
    batch.forEach((src,j)=>{
      const r=results[j];
      if(r.error){
        Logger.log('Feed err ['+src.name+']: '+r.error);
        setSourceHealth_(health,src.name,false,r.error,0);
        logError('fetchAndStoreNews:'+src.name,r.error);
      }else{
        let itemCount=0;
        // Duyệt tới 20 bài đầu của feed, lấy tối đa MAX_PER_SOURCE bài CHƯA CÓ. Trước đây chỉ xét đúng 5 bài đầu: feed cập
        // nhật dồn cục (VD VnExpress đăng 20 bài một lúc) thì lượt sau 5 bài đầu đều đã có → bỏ lỡ hết phần còn lại.
        r.items.slice(0,20).forEach(item=>{
          if(itemCount>=MAX_PER_SOURCE)return;
          const tKey=normTitleKey(src.name,item.title);
          const hasValidTitle=item.title&&item.title.trim().length>0;
          // Chuẩn hoá ngày đăng về ISO ngay khi lưu; ngày lỗi → dùng thời điểm lấy tin
          const pub=toIsoDate_(item.pubDate)||nowIso;
          // Bài sâu trong feed đã đăng quá 2 ngày → bỏ qua (tránh kéo lại bài cũ đã bị dọn hoặc đã xoá tay)
          if(Date.parse(pub)<Date.now()-48*3600000)return;
          // Các báo cùng hệ thống (CafeF/CafeBiz/GenK…) đăng lại y hệt tiêu đề của nhau → chỉ giữ bản đầu tiên
          const gKey=globalTitleKey_(item.title);
          if(gKey&&existingGlobal.has(gKey))return;
          if(item.link&&hasValidTitle&&!existing.has(item.link)&&!existingTitles.has(tKey)){
            existing.add(item.link);existingTitles.add(tKey);if(gKey)existingGlobal.add(gKey);
            newRows.push([Utilities.getUuid(),item.title,item.link,item.description,src.name,src.topic,src.topicLabel,pub,new Date().toISOString(),item.imageUrl||'']);
            itemCount++;
          }
        });
        setSourceHealth_(health,src.name,true,'',itemCount);
      }
      processed++;
    });
  }
  _saveSourceHealthMap(health);
  if(allSources.length)props.setProperty('fetchRotateIdx',String((startIdx+processed)%allSources.length));

  // BẢO TRÌ TRONG BỘ NHỚ: bỏ bài quá DAYS_TO_KEEP ngày, bài spam quá hạn, giữ tối đa N bài mới nhất
  const settings=getAppSettings();
  const res=maintainArticleRows_(existingRows.concat(newRows),{
    keepDays:DAYS_TO_KEEP,
    spamDays:parseInt(settings.spamRetentionDays)||7,
    maxKeep:parseInt(settings.maxArticlesKeep)||0
  });
  // GHI SHEET 1 LẦN DUY NHẤT + làm nóng cache để người mở app tiếp theo không phải chờ đọc sheet
  writeArticleRows_(sheet,res.rows);
  refreshArticleCache_(res.rows);
  // Chốt ghi xuống Sheet ngay — mọi thay đổi đang chờ được gửi đi ở đây thay vì dồn tới cuối lượt
  SpreadsheetApp.flush();
  // 📡 AI Radar chạy ở LƯỢT RIÊNG (trigger scanAIRadarScheduled) — gộp chung 1 lượt với lấy tin từng làm Sheets bị timeout
  ensureRadarTrigger_();
  Logger.log('✅ Thêm '+newRows.length+' bài từ '+processed+'/'+sources.length+' nguồn'+(stoppedEarly?' (dừng sớm do sắp hết thời gian — phần còn lại chạy ở lượt sau)':'')+
    ' | Dọn: '+res.removedOld+' quá hạn, '+res.removedSpam+' spam, '+res.removedTrim+' vượt giới hạn, '+res.removedInvalid+' lỗi tiêu đề | Tổng: '+res.rows.length);
}
// ════ Chuyển đổi dữ liệu 1 lần (2026-12) — chạy ở lượt lấy tin đầu tiên sau khi deploy bản này ════
// • Config: bỏ nguồn trùng URL (Dân Trí khai 2 lần), đặt tên riêng cho 2 nguồn cùng tên "BBC", sửa chủ đề các nguồn
//   công nghệ/tài chính đang bị xếp vào "Tổng hợp".
// • AppSettings: đổi model Gemini đã ngừng hoạt động, nâng giới hạn số bài giữ lại lên 2000 (~2-3 ngày tin).
// • Articles: các bài cũ cũng được đổi tên nguồn/chủ đề theo đúng quy tắc trên (xem remapArticleRowV1_).
const TOPIC_LABELS_={congnghe:'🖥️ Công Nghệ',taichinh:'💰 Tài Chính',tonghop:'🌍 Tổng Hợp'};
const SOURCE_TOPIC_FIX_V1_={'Tinh Tế':'congnghe','GenK':'congnghe','Theverge':'congnghe','CafeBiz':'taichinh','Cafef':'taichinh'};
function bbcNameForUrl_(url){return /bbc\.co\.uk\/vietnamese|bbc\.com\/vietnamese/i.test(url||'')?'BBC Tiếng Việt':'BBC World';}
function remapArticleRowV1_(r){
  if(r[4]==='BBC')r[4]=bbcNameForUrl_(r[2]);
  const t=SOURCE_TOPIC_FIX_V1_[r[4]];
  if(t&&r[5]!==t){r[5]=t;r[6]=TOPIC_LABELS_[t];}
  return r;
}
// 2026-12: bổ sung nguồn tin chất lượng (đã kiểm tra RSS chạy + app lấy được toàn văn). Chỉ thêm nguồn CHƯA có
// (so theo URL), chạy 1 lần cho mỗi sheet; muốn bỏ nguồn nào thì bỏ tick "Kích hoạt" hoặc xoá dòng — sẽ không bị thêm lại.
const EXTRA_SOURCES_V2_=[
  ['VnEconomy','https://vneconomy.vn/tai-chinh.rss','taichinh'],
  ['Al Jazeera','https://www.aljazeera.com/xml/rss/all.xml','tonghop'],
  ['DW','https://rss.dw.com/rdf/rss-en-all','tonghop']
];
const EXTRA_RADAR_SOURCES_V2_=[
  ['The Decoder','https://the-decoder.com/feed/','ai','en',6],
  ['Simon Willison','https://simonwillison.net/atom/everything/','filter','en',4],
  ['Apple Machine Learning','https://machinelearning.apple.com/rss.xml','official','en',3],
  ['AWS Machine Learning','https://aws.amazon.com/blogs/machine-learning/feed/','official','en',3],
  ['Meta Engineering','https://engineering.fb.com/feed/','filter','en',3],
  ['Google News · Anthropic & Claude','https://news.google.com/rss/search?q=(Anthropic%20OR%20%22Claude%20AI%22)%20when%3A2d&hl=en-US&gl=US&ceid=US:en','gnews','en',6]
];
function appendMissingRows_(sheet,rows,urlCol){
  const have={};sheet.getDataRange().getValues().slice(1).forEach(r=>{have[(r[urlCol]+'').trim()]=1;});
  const add=rows.filter(r=>!have[r[urlCol]]);
  if(!add.length)return 0;
  const start=sheet.getLastRow()+1;
  sheet.getRange(start,1,add.length,add[0].length).setValues(add);
  try{sheet.getRange(start,5,add.length,1).insertCheckboxes();sheet.getRange(start,5,add.length,1).setValue(true);}catch(e){}
  return add.length;
}
function addExtraSourcesV2_(){
  const props=PropertiesService.getScriptProperties();
  if(props.getProperty('sourcesAddedV2')==='1')return;
  try{
    const cfg=safeGetSheet(SHEET_CONFIG);
    if(!cfg)return;
    const n=appendMissingRows_(cfg,EXTRA_SOURCES_V2_.map(x=>[x[0],x[1],x[2],TOPIC_LABELS_[x[2]]||x[2],true,0]),1);
    invalidateSourcePriorityCache();
    props.setProperty('sourcesAddedV2','1');
    Logger.log('✅ Thêm '+n+' nguồn tin mới (V2)');
  }catch(e){logError('addExtraSourcesV2_',e.message);}
}
function addExtraRadarSourcesV2_(){
  const props=PropertiesService.getScriptProperties();
  if(props.getProperty('radarSourcesAddedV2')==='1')return;
  try{
    const sh=safeGetSheet(SHEET_AI_SOURCES);
    if(!sh||sh.getLastRow()<2)return; // sheet chưa tạo xong → để lần sau
    const n=appendMissingRows_(sh,EXTRA_RADAR_SOURCES_V2_.map(x=>[x[0],x[1],x[2],x[3],true,x[4]]),1);
    props.setProperty('radarSourcesAddedV2','1');
    Logger.log('✅ Thêm '+n+' nguồn AI Radar mới (V2)');
  }catch(e){logError('addExtraRadarSourcesV2_',e.message);}
}
function migrateDataV1_(){
  const props=PropertiesService.getScriptProperties();
  if(props.getProperty('dataMigratedV1')==='1')return;
  try{
    const cfg=safeGetSheet(SHEET_CONFIG);
    if(cfg){
      const raw=cfg.getDataRange().getValues();
      const seen={},del=[];
      for(let i=1;i<raw.length;i++){
        const url=(raw[i][1]+'').trim();
        if(!url)continue;
        if(seen[url]){del.push(i+1);continue;}
        seen[url]=true;
        let name=raw[i][0]+'';
        if(name==='BBC'){name=bbcNameForUrl_(url);cfg.getRange(i+1,1).setValue(name);}
        const t=SOURCE_TOPIC_FIX_V1_[name];
        if(t&&raw[i][2]!==t)cfg.getRange(i+1,3,1,2).setValues([[t,TOPIC_LABELS_[t]]]);
      }
      del.reverse().forEach(r=>cfg.deleteRow(r));
      invalidateSourcePriorityCache();
    }
    const st=getAppSettings_raw();
    if(!st.geminiModel||/^gemini-(1\.|pro)/i.test(st.geminiModel))saveAppSetting_('geminiModel',GEMINI_DEFAULT_MODEL);
    if((parseInt(st.maxArticlesKeep)||0)>0&&(parseInt(st.maxArticlesKeep)||0)<2000)saveAppSetting_('maxArticlesKeep','2000');
    props.setProperty('dataMigratedV1','1');
    Logger.log('✅ Đã chuyển đổi dữ liệu V1 (Config/AppSettings)');
  }catch(e){logError('migrateDataV1_',e.message);}
}
// Tải nhiều RSS song song. Trả về mảng cùng thứ tự: {items:[...]} hoặc {error:'...'}
function fetchRSSBatch_(urls){
  const reqs=urls.map(u=>({url:u,muteHttpExceptions:true,headers:{'User-Agent':'Mozilla/5.0 (compatible; Googlebot/2.1)'}}));
  let responses=null;
  try{responses=UrlFetchApp.fetchAll(reqs);}catch(e){responses=null;} // 1 nguồn lỗi mạng làm hỏng cả lô → thử từng nguồn
  return urls.map((u,i)=>{
    try{
      if(!responses)return{items:fetchRSS(u)};
      const res=responses[i];
      const code=res.getResponseCode();
      if(code!==200)return{error:'HTTP '+code+' khi tải RSS'};
      return{items:parseRSSText_(res.getContentText())};
    }catch(e){return{error:e.message};}
  });
}
function setupAutoTrigger_(){
  ScriptApp.getProjectTriggers().forEach(t=>{if(t.getHandlerFunction()==='fetchAndStoreNews')ScriptApp.deleteTrigger(t);});
  ScriptApp.newTrigger('fetchAndStoreNews').timeBased().everyHours(1).create();
  ScriptApp.getProjectTriggers().forEach(t=>{if(t.getHandlerFunction()==='scanAIRadarScheduled')ScriptApp.deleteTrigger(t);});
  ScriptApp.newTrigger('scanAIRadarScheduled').timeBased().everyHours(1).create();
  PropertiesService.getScriptProperties().setProperty('radarTriggerV1','1');
  Logger.log('✅ Trigger created: every 1 hour (lấy tin + AI Radar)');
}

// ============================================================
// Sheets setup
// ============================================================
function setupSheets_(){
  const ss=ss_();

  // Articles sheet
  if(!ss.getSheetByName(SHEET_ARTICLES)){
    const sh=ss.insertSheet(SHEET_ARTICLES);
    sh.getRange('H:I').setNumberFormat('@'); // pubDate/fetchDate luôn là văn bản ISO
    sh.appendRow(['id','title','link','description','source','topic','topicLabel','pubDate','fetchDate','imageUrl']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,10).setBackground('#1a73e8').setFontColor('#fff').setFontWeight('bold');
    Logger.log('✅ Created sheet: '+SHEET_ARTICLES);
  }

  // Config sheet
  if(!ss.getSheetByName(SHEET_CONFIG)){
    const sh=ss.insertSheet(SHEET_CONFIG);
    sh.appendRow(['Tên nguồn','RSS URL','Topic ID','Topic Label','Kích hoạt','Độ ưu tiên']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,6).setBackground('#34a853').setFontColor('#fff').setFontWeight('bold');
    const defs=getDefaultSources();
    defs.forEach(s=>sh.appendRow([s.name,s.url,s.topic,s.topicLabel,true,0]));
    sh.getRange(2,5,defs.length,1).insertCheckboxes();
    [160,420,120,160,90,100].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_CONFIG+' with '+defs.length+' sources');
  } else {
    // Nếu sheet đã tồn tại từ trước khi có cột "Độ ưu tiên" — tự bổ sung thêm cột, không phá dữ liệu cũ
    const sh=ss.getSheetByName(SHEET_CONFIG);
    const hdr=sh.getRange(1,1,1,sh.getLastColumn()||1).getValues()[0];
    if(hdr.indexOf('Độ ưu tiên')===-1){
      const col=hdr.length+1;
      sh.getRange(1,col).setValue('Độ ưu tiên').setBackground('#34a853').setFontColor('#fff').setFontWeight('bold');
      sh.setColumnWidth(col,100);
      const lastRow=sh.getLastRow();
      if(lastRow>1)sh.getRange(2,col,lastRow-1,1).setValue(0);
      Logger.log('✅ Đã bổ sung cột "Độ ưu tiên" vào sheet Config');
    }
  }

  // AppSettings sheet — lưu API key Gemini và cấu hình AI
  if(!ss.getSheetByName(SHEET_SETTINGS)){
    const sh=ss.insertSheet(SHEET_SETTINGS);
    sh.appendRow(['key','value','description']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,3).setBackground('#4a4a4a').setFontColor('#fff').setFontWeight('bold');
    // Giá trị mặc định
    sh.appendRow(['geminiModel',  'gemini-2.5-flash', 'Model AI sử dụng']);
    sh.appendRow(['geminiDailyLimit', '50',            'Giới hạn gọi AI mỗi ngày']);
    sh.appendRow(['geminiMaxLength',  '200',           'Số từ tối đa khi tóm tắt']);
    sh.appendRow(['spamRetentionDays', '7',             'Số ngày giữ bài spam trước khi tự xoá (5 hoặc 7)']);
    [150,300,250].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_SETTINGS);
  }

  // Highlights sheet — Sổ trích dẫn, đồng bộ đa thiết bị
  if(!ss.getSheetByName(SHEET_HIGHLIGHTS)){
    const sh=ss.insertSheet(SHEET_HIGHLIGHTS);
    sh.appendRow(['id','articleId','link','title','source','topicLabel','text','note','createdAt','tags']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,10).setBackground('#8e44ad').setFontColor('#fff').setFontWeight('bold');
    [140,160,260,220,120,140,320,220,160,160].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_HIGHLIGHTS);
  } else {
    // Nếu sheet đã tồn tại từ trước khi có cột tags — tự bổ sung thêm cột, không phá dữ liệu cũ
    const sh=ss.getSheetByName(SHEET_HIGHLIGHTS);
    const hdr=sh.getRange(1,1,1,sh.getLastColumn()||1).getValues()[0];
    if(hdr.indexOf('tags')===-1){
      sh.getRange(1,hdr.length+1).setValue('tags').setBackground('#8e44ad').setFontColor('#fff').setFontWeight('bold');
      sh.setColumnWidth(hdr.length+1,160);
      Logger.log('✅ Đã bổ sung cột "tags" vào sheet Highlights');
    }
  }

  // SpamKeywords sheet — từ điển từ khoá spam, kiểm tra động mỗi lần tải feed
  if(!ss.getSheetByName(SHEET_SPAM_KEYWORDS)){
    const sh=ss.insertSheet(SHEET_SPAM_KEYWORDS);
    sh.appendRow(['keyword','addedAt']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,2).setBackground('#e53935').setFontColor('#fff').setFontWeight('bold');
    [220,180].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_SPAM_KEYWORDS);
  }

  // SpamOverrides sheet — đánh dấu thủ công (spam / không phải spam), ưu tiên hơn từ khoá
  if(!ss.getSheetByName(SHEET_SPAM_OVERRIDES)){
    const sh=ss.insertSheet(SHEET_SPAM_OVERRIDES);
    sh.appendRow(['articleId','status','markedAt']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,3).setBackground('#e53935').setFontColor('#fff').setFontWeight('bold');
    [160,100,180].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_SPAM_OVERRIDES);
  }

  // SourceNoise sheet — đoạn text người dùng đánh dấu "rác" khi đọc bài, lọc riêng theo domain cho lần fetch sau
  if(!ss.getSheetByName(SHEET_SOURCE_NOISE)){
    const sh=ss.insertSheet(SHEET_SOURCE_NOISE);
    sh.appendRow(['domain','pattern','addedAt']);
    sh.setFrozenRows(1);
    sh.getRange(1,1,1,3).setBackground('#8e44ad').setFontColor('#fff').setFontWeight('bold');
    [160,480,160].forEach((w,i)=>sh.setColumnWidth(i+1,w));
    Logger.log('✅ Created sheet: '+SHEET_SOURCE_NOISE);
  }
}

// ============================================================
// Sổ trích dẫn (Highlights) — đồng bộ đa thiết bị qua Google Sheet
// ============================================================
function getHighlightsFromServer_() {
  try {
    const sheet = safeGetSheet(SHEET_HIGHLIGHTS);
    if (!sheet) return [];
    const raw = sheet.getDataRange().getValues();
    if (raw.length <= 1) return [];
    const headers = raw[0];
    return raw.slice(1).filter(r => r[0]).map(r => {
      const o = {};
      headers.forEach((h,i) => o[h] = r[i]!=null ? r[i].toString() : '');
      return o;
    });
  } catch(e) {
    Logger.log('getHighlightsFromServer error: '+e.message);
    return [];
  }
}

function saveHighlightToServer_(entry) {
  try {
    ensureSheets_();
    const sheet = safeGetSheet(SHEET_HIGHLIGHTS);
    if (!sheet) return {ok:false, error:'Sheet not found'};
    const row = [
      entry.id||'', entry.articleId||'', entry.link||'', entry.title||'',
      entry.source||'', entry.topicLabel||'', entry.text||'', entry.note||'', entry.createdAt||'', entry.tags||''
    ];
    const raw = sheet.getDataRange().getValues();
    for (let i=1; i<raw.length; i++) {
      if (raw[i][0]+'' === entry.id+'') {
        sheet.getRange(i+1,1,1,10).setValues([row]);
        return {ok:true, updated:true};
      }
    }
    sheet.appendRow(row);
    return {ok:true, updated:false};
  } catch(e) {
    Logger.log('saveHighlightToServer error: '+e.message);
    return {ok:false, error:e.message};
  }
}

function deleteHighlightFromServer_(id) {
  try {
    const sheet = safeGetSheet(SHEET_HIGHLIGHTS);
    if (!sheet) return {ok:true};
    const raw = sheet.getDataRange().getValues();
    for (let i=raw.length-1; i>=1; i--) {
      if (raw[i][0]+'' === id+'') sheet.deleteRow(i+1);
    }
    return {ok:true};
  } catch(e) {
    Logger.log('deleteHighlightFromServer error: '+e.message);
    return {ok:false, error:e.message};
  }
}

// ============================================================
// Xuất Sổ Trích Dẫn ra Google Doc + link PDF
// ============================================================
function exportQuoteNotebook_() {
  try {
    const quotes = getHighlightsFromServer_();
    if (!quotes.length) return {ok:false, error:'Sổ trích dẫn trống, chưa có gì để xuất'};

    // Mới nhất trước, giống thứ tự hiển thị trong app
    quotes.sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));

    const now = new Date();
    const docName = 'Sổ Trích Dẫn - ' + Utilities.formatDate(now, 'GMT+7', 'dd-MM-yyyy HH:mm');
    const doc = DocumentApp.create(docName);
    const body = doc.getBody();

    // Tiêu đề
    body.appendParagraph('📖 Sổ Trích Dẫn')
        .setHeading(DocumentApp.ParagraphHeading.TITLE);
    body.appendParagraph('Xuất lúc ' + Utilities.formatDate(now, 'GMT+7', "dd/MM/yyyy 'lúc' HH:mm") + ' — ' + quotes.length + ' trích dẫn')
        .setForegroundColor('#8E8E93').setItalic(true).setFontSize(10);
    body.appendHorizontalRule();

    quotes.forEach(function(q) {
      const headLine = (q.source||'Không rõ nguồn') + (q.title ? '  —  ' + q.title : '');
      const head = body.appendParagraph(headLine);
      head.setBold(true).setFontSize(13).setSpacingBefore(14);

      let metaLine = formatVNDate_(q.createdAt);
      const meta = body.appendParagraph(metaLine);
      meta.setForegroundColor('#8E8E93').setFontSize(9).setSpacingAfter(2);

      const quote = body.appendParagraph('"' + (q.text||'') + '"');
      quote.setItalic(true).setForegroundColor('#333333').setIndentStart(24).setFontSize(11.5);

      if (q.note && q.note.trim()) {
        const note = body.appendParagraph('📝 ' + q.note.trim());
        note.setForegroundColor('#8e44ad').setFontSize(10).setIndentStart(24).setSpacingBefore(4);
      }

      if (q.link) {
        const linkPara = body.appendParagraph('🔗 ' + q.link);
        linkPara.setForegroundColor('#1565C0').setFontSize(8.5).setSpacingBefore(4);
        try { linkPara.editAsText().setLinkUrl(0, q.link.length-1, q.link); } catch(e) {}
      }
    });

    doc.saveAndClose();
    const docId = doc.getId();
    // Trước đây luôn bật "ai có link cũng xem được". Giờ: nếu biết người đang dùng là ai thì giữ riêng tư (chỉ thêm quyền
    // xem cho đúng người đó nếu khác chủ sở hữu); chỉ khi không xác định được người dùng mới bật chia sẻ qua link như cũ.
    try {
      const viewer = Session.getActiveUser().getEmail();
      const owner = Session.getEffectiveUser().getEmail();
      if (viewer) { if (viewer !== owner) DriveApp.getFileById(docId).addViewer(viewer); }
      else DriveApp.getFileById(docId).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch(e) { Logger.log('setSharing warning: '+e.message); }

    return {
      ok: true,
      count: quotes.length,
      docUrl: 'https://docs.google.com/document/d/'+docId+'/edit',
      pdfUrl: 'https://docs.google.com/document/d/'+docId+'/export?format=pdf'
    };
  } catch(e) {
    Logger.log('exportQuoteNotebook error: '+e.message);
    return {ok:false, error:e.message};
  }
}
function formatVNDate_(iso) {
  try { return Utilities.formatDate(new Date(iso), 'GMT+7', 'dd/MM/yyyy HH:mm'); }
  catch(e) { return iso||''; }
}

// ============================================================
// Spam — xem danh sách, thêm/xoá từ khoá, đánh dấu spam/không spam
// ============================================================
function getSpamArticles(page, search, source, topic) {
  try {
    let rows = getCachedRows();
    if (!rows) {
      const sheet = safeGetSheet(SHEET_ARTICLES);
      if (!sheet) return emptyPage();
      const raw = sheet.getDataRange().getValues();
      if (raw.length <= 1) return emptyPage();
      const headers = raw[0];
      rows = raw.slice(1).map(r => {
        const o = {};
        headers.forEach((h,i) => o[h] = r[i]!=null ? r[i].toString() : '');
        return o;
      });
      setCachedRows(rows);
    }
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    let filtered = rows.filter(a => isArticleSpam(a, spamRegex, spamOv));
    // Gắn kèm lý do + từ khoá khớp để client highlight
    filtered = filtered.map(a => {
      const info = getSpamReason(a, spamKw, spamOv);
      return Object.assign({}, a, {_spamReason: info.reason, _spamMatched: info.matched});
    });
    if (source && source.trim()) {
      filtered = filtered.filter(a => a.source === source);
    }
    // FIX: thêm bộ lọc theo chủ đề — đồng bộ với Feed, giờ tab Spam cũng lọc được theo chủ đề chứ không chỉ nguồn
    if (topic && topic.trim()) {
      filtered = filtered.filter(a => a.topic === topic);
    }
    if (search && search.trim()) {
      const q = removeDiacritics(search.toLowerCase());
      filtered = filtered.filter(a => removeDiacritics(a.title.toLowerCase()).includes(q) || removeDiacritics(a.description.toLowerCase()).includes(q));
    }
    filtered.sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
    const SIZE=20, p=Math.max(1,parseInt(page)||1);
    return {articles:filtered.slice((p-1)*SIZE,p*SIZE),total:filtered.length,page:p,pageSize:SIZE};
  } catch(e) {
    Logger.log('getSpamArticles: '+e.message);
    return emptyPage();
  }
}

// Đếm số bài spam theo từng nguồn — dùng để hiển thị combobox nguồn kèm số lượng ở tab Spam
function getSpamSourceCounts() {
  try {
    let rows = getCachedRows();
    if (!rows) {
      const sheet = safeGetSheet(SHEET_ARTICLES);
      if (!sheet) return {};
      const raw = sheet.getDataRange().getValues();
      if (raw.length <= 1) return {};
      const headers = raw[0];
      rows = raw.slice(1).map(r => {
        const o = {};
        headers.forEach((h,i) => o[h] = r[i]!=null ? r[i].toString() : '');
        return o;
      });
      setCachedRows(rows);
    }
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    const counts = {};
    rows.filter(a => isArticleSpam(a, spamRegex, spamOv)).forEach(a => {
      const s = a.source || 'Không rõ';
      counts[s] = (counts[s] || 0) + 1;
    });
    return counts;
  } catch(e) { return {}; }
}
// Đếm số bài KHÔNG phải spam theo từng nguồn — dùng cho dropdown nguồn ở tab Tin tức (trước đây chỉ Spam có số
// lượng kèm theo, Tin tức thì không).
function getFeedSourceCounts() {
  try {
    const rows = loadArticleRows();
    const spamKw = getSpamKeywordsCached(), spamOv = getSpamOverridesCached();
    const spamRegex = buildSpamRegex(spamKw);
    const counts = {};
    rows.filter(a => !isArticleSpam(a, spamRegex, spamOv)).forEach(a => {
      const s = a.source || 'Không rõ';
      counts[s] = (counts[s] || 0) + 1;
    });
    return counts;
  } catch(e) { return {}; }
}

function getSpamKeywordList() {
  try {
    const sheet = safeGetSheet(SHEET_SPAM_KEYWORDS);
    if (!sheet) return [];
    const raw = sheet.getDataRange().getValues();
    return raw.slice(1).map((r,i) => ({keyword:r[0]+'', addedAt:r[1]+'', row:i+2})).filter(k=>k.keyword);
  } catch(e) { return []; }
}
function addSpamKeyword_(keyword) {
  try {
    keyword = (keyword||'').trim().toLowerCase();
    if (!keyword) return {ok:false, error:'Từ khoá trống'};
    ensureSheets_();
    const sheet = safeGetSheet(SHEET_SPAM_KEYWORDS);
    const raw = sheet.getDataRange().getValues();
    const exists = raw.slice(1).some(r => (r[0]+'').toLowerCase().trim() === keyword);
    if (exists) return {ok:false, error:'Từ khoá đã tồn tại'};
    sheet.appendRow([keyword, new Date().toISOString()]);
    invalidateSpamCache();
    return {ok:true};
  } catch(e) { return {ok:false, error:e.message}; }
}
function removeSpamKeyword_(row) {
  try {
    const sheet = safeGetSheet(SHEET_SPAM_KEYWORDS);
    if (!sheet) return {ok:false};
    sheet.deleteRow(row);
    invalidateSpamCache();
    return {ok:true};
  } catch(e) { return {ok:false, error:e.message}; }
}
function updateSpamKeyword_(row, newKeyword) {
  try {
    newKeyword = (newKeyword||'').trim().toLowerCase();
    if (!newKeyword) return {ok:false, error:'Từ khoá trống'};
    const sheet = safeGetSheet(SHEET_SPAM_KEYWORDS);
    if (!sheet) return {ok:false};
    sheet.getRange(row,1).setValue(newKeyword);
    invalidateSpamCache();
    return {ok:true};
  } catch(e) { return {ok:false, error:e.message}; }
}

function markArticleSpam_(articleId, isSpam) {
  try {
    ensureSheets_();
    const sheet = safeGetSheet(SHEET_SPAM_OVERRIDES);
    const status = isSpam ? 'spam' : 'notspam';
    const raw = sheet.getDataRange().getValues();
    for (let i=1; i<raw.length; i++) {
      if ((raw[i][0]+'') === (articleId+'')) {
        sheet.getRange(i+1,2,1,2).setValues([[status, new Date().toISOString()]]);
        invalidateSpamCache();
        return {ok:true};
      }
    }
    sheet.appendRow([articleId, status, new Date().toISOString()]);
    invalidateSpamCache();
    return {ok:true};
  } catch(e) { return {ok:false, error:e.message}; }
}

// ════ Từ khoá đang nổi — cụm 2 từ xuất hiện nhiều nhất trong tiêu đề tin 2 ngày gần đây ════
function stripDiacritics(s){
  return (s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/g,'d').replace(/Đ/g,'D');
}
function getTrendingKeywords() {
  try {
    const cache = CacheService.getScriptCache();
    const hit = cache.get('trending_v2');
    if (hit) return JSON.parse(hit);
    let rows = getCachedRows();
    if (!rows) rows = loadArticleRows();
    const cutoff = Date.now() - 36*3600000;
    // Từ đệm/chung chung (đã bỏ dấu) — cụm có chứa các từ này không được tính
    const stop = new Set(('va la cua cho voi trong nhung duoc khong de tren tai sau truoc nay do the mot hai ba bon nam sau bay tam chin muoi ve theo sang chieu toi ' +
      'nguoi ong ba anh chi em tin moi cac se da bi vi nhu neu hay con rang khi giua ca nen tu den ra vao len xuong lai thi ma cung van dang co nhieu it ' +
      'hon nhat rat qua lam viec dieu nao gi sao bao hom ngay thang tuan gio phut luc nua ty trieu nghin ngan dong usd ' +
      'the of to in a an and for on with is are at by from as be was its it this that how why what who new says say after over into than more ' +
      'video anh clip toan canh truc tiep bang dau cuoi gan xa vua sap khien giup muon can phai').split(/\s+/));
    // Cụm quá chung chung (ngày nào cũng xuất hiện)
    const stopPhrase = new Set(['viet nam','ha noi','tp hcm','thanh pho','the gioi','nguoi dan','doanh nghiep','thi truong','gia tri','chinh phu',
      'thu tuong','ngan hang','cong ty','tang truong','dau tu','kinh te','hoc sinh','sinh vien','dien thoai','cong nghe','tri tue','nhan tao','tieu dung',
      'trung quoc','han quoc','nhat ban','hoa ky','chau au','chau a','chu tich','nghien cuu','phat hien','san xuat','bat ngo','cong trinh','tong thong',
      'bo truong','gia vang','ty gia','co phieu','chung khoan','bat dong','dong san','nha dau','ra mat','ket qua','thong tin','hoat dong','bo chinh','phat trien','quoc hoi','ubnd','dia phuong','quoc gia','toan quoc','trong nuoc']);
    // Âm tiết tiếng Việt (đã bỏ dấu) như Trung, Long, Thanh… → không phải tên hãng; Trump, Hormuz, VinFuture thì không khớp
    const VN_SYLLABLE = /^(ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnpqrstvx])?[aeiouy]{1,3}(ch|ng|nh|[cmnpt])?$/;
    const BRAND_STOP = new Set(['vietnam','world','tphcm','show','cup','sea','games','viet','nam','the','new','this','how','why','what','with','from','video','live']);
    const hasVN = t => /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(t);
    const stats = {}; // cụm → {n: số bài, src: {nguồn:1}, show: dạng hiển thị, proper: số lần là tên riêng}
    rows.forEach(a => {
      const p = new Date(a.pubDate).getTime();
      if (isNaN(p) || p < cutoff) return;
      const title = a.title||'';
      const vnTitle = hasVN(title); // tiêu đề tiếng Việt viết hoa đầu câu → chữ hoa giữa câu là TÊN RIÊNG (người, hãng, địa danh)
      const words = title.replace(/[^\p{L}\p{N}\s]/gu,' ').split(/\s+/).filter(Boolean);
      const keys = words.map(w => stripDiacritics(w.toLowerCase()));
      const isCap = i => i>0 && /^\p{Lu}/u.test(words[i]);
      const seenInTitle = {};
      const add = (key, i, len, proper) => {
        if (seenInTitle[key]) return; seenInTitle[key]=1;
        const st = stats[key] || (stats[key] = {n:0, src:{}, show:{}, len, proper:0});
        st.n++; st.src[a.source]=1; if (proper) st.proper++;
        const disp = words.slice(i, i+len).join(' ');
        st.show[disp] = (st.show[disp]||0)+1;
      };
      // 1 từ: tên hãng/sản phẩm viết hoa không dấu (Bitcoin, Starlink, Nvidia…) trong tiêu đề tiếng Việt
      if (vnTitle) words.forEach((w,i) => {
        if (isCap(i) && w.length>=4 && !hasVN(w) && !/^\d/.test(w) && !BRAND_STOP.has(keys[i]) && !VN_SYLLABLE.test(keys[i])) add(keys[i], i, 1, true);
      });
      for (let len=2; len<=3; len++) {
        for (let i=0; i+len<=words.length; i++) {
          const ks = keys.slice(i, i+len);
          if (ks.some(k => stop.has(k) || k.length<2 || /^\d+$/.test(k))) continue;
          if (ks.filter(k=>k.length>=3).length < len-1) continue;
          const key = ks.join(' ');
          if (stopPhrase.has(key) || (len===3 && (stopPhrase.has(ks[0]+' '+ks[1]) || stopPhrase.has(ks[1]+' '+ks[2])))) continue;
          let proper = vnTitle;
          for (let k=i; k<i+len && proper; k++) if (!isCap(k)) proper = false;
          add(key, i, len, proper);
        }
      }
    });
    // Điểm: ưu tiên cụm được NHIỀU NGUỒN khác nhau nhắc tới (tin nóng thật) và là TÊN RIÊNG (Jensen Huang, Starlink…);
    // cụm từ thường (bất ngờ, phát hiện…) phải được rất nhiều nguồn nhắc mới được tính.
    const cand = Object.keys(stats).map(k => {
      const st = stats[k], ns = Object.keys(st.src).length, proper = st.proper >= st.n*0.6;
      return {key:k, n:st.n, ns, len:st.len, proper, score: (ns*3 + st.n + (st.len===3?1:0)) * (proper?2:1),
        show: Object.keys(st.show).sort((x,y)=>st.show[y]-st.show[x])[0]};
    }).filter(c => c.n>=3 && c.ns>=2 && (c.proper || (c.len>=2 && c.ns>=5)));
    // Cụm 3 từ phủ gần hết số bài của cụm 2 từ bên trong nó → dùng cụm 3 từ (rõ nghĩa hơn), bỏ cụm 2 từ
    const byKey = {}; cand.forEach(c=>byKey[c.key]=c);
    cand.forEach(c => { if (c.len!==3) return; const w=c.key.split(' ');
      [w[0]+' '+w[1], w[1]+' '+w[2]].forEach(sub => { const b=byKey[sub]; if (b && c.n >= b.n*0.7) b.drop=true; }); });
    cand.sort((x,y)=>y.score-x.score);
    const picked = [];
    for (const c of cand) {
      if (c.drop) continue;
      // Bỏ cụm "dính" vào cụm đã chọn (chung 1 từ và ít bài hơn) — thường là cùng 1 sự kiện
      const w = c.key.split(' ');
      if (picked.some(p => p.key.split(' ').some(x => w.indexOf(x)>=0) && c.n <= p.n)) continue;
      picked.push(c);
      if (picked.length>=10) break;
    }
    const out = picked.map(c => ({keyword: c.proper ? c.show : c.show.toLowerCase(), count: c.n, sources: c.ns}));
    try { cache.put('trending_v2', JSON.stringify(out), 600); } catch(e) {}
    return out;
  } catch(e) { Logger.log('getTrendingKeywords: '+e.message); return []; }
}
function emptyPage(){return{articles:[],total:0,page:1,pageSize:20};}
function emptyStats(){return{total:0,byTopic:{},lastFetch:null};}
function invalidateCache(){clearCachedRows();try{CacheService.getScriptCache().remove('stats_v3');}catch(e){}}
function safeGetSheet(n){try{return ss_().getSheetByName(n);}catch(e){return null;}}
// FIX: lớp chống trùng thứ 2 theo (nguồn + tiêu đề đã chuẩn hoá) — một số nguồn RSS trả về URL KHÁC NHAU cho CÙNG
// 1 bài ở mỗi lần fetch (VD: tham số theo dõi/tracking đổi mỗi lần), khiến chỉ so khớp URL (getExistingLinks ở trên)
// không phát hiện được, dẫn đến 1 bài bị lưu lặp lại nhiều lần theo thời gian — đây là nguyên nhân phổ biến nhất
// gây trùng lặp "trong 1 nguồn" mà người dùng gặp phải. Chỉ so khớp trong CÙNG 1 nguồn (ghép tiêu đề với tên nguồn
// làm khoá), không so khớp chéo giữa các nguồn khác nhau, để tránh gộp nhầm 2 bài khác nhau tình cờ trùng tiêu đề.
function normTitleKey(source,title){return (source||'').trim()+'|'+(title||'').trim().toLowerCase().replace(/\s+/g,' ');}
// ════ Xoá 1 bài viết (từ menu "⋯" trên card, cả tab Tin tức lẫn Spam) ════
// force=true bỏ qua cảnh báo bảo vệ Sổ trích dẫn — chỉ dùng sau khi client đã hỏi lại người dùng
function deleteSingleArticle_(id, force) {
  return withArticlesLock_(() => deleteSingleArticleLocked_(id, force));
}
function deleteSingleArticleLocked_(id, force) {
  try {
    const sheet = safeGetSheet(SHEET_ARTICLES);
    if (!sheet) return {ok:false, error:'Sheet not found'};
    if (!force) {
      const protectedIds = getHighlightedArticleIds();
      if (protectedIds.has(id+'')) return {ok:false, protectedByHighlight:true};
    }
    const raw = sheet.getDataRange().getValues();
    for (let i=1; i<raw.length; i++) {
      if ((raw[i][0]+'') === (id+'')) {
        sheet.deleteRow(i+1);
        invalidateCache();
        return {ok:true};
      }
    }
    return {ok:false, error:'Không tìm thấy bài viết (có thể đã bị xoá)'};
  } catch(e) {
    return {ok:false, error:e.message};
  }
}
// Trả về Set gồm cả articleId lẫn link đã trích dẫn, để so khớp chắc chắn dù cột nào được dùng làm khoá.
function getHighlightedArticleIds() {
  try {
    const sheet = safeGetSheet(SHEET_HIGHLIGHTS);
    if (!sheet) return new Set();
    const raw = sheet.getDataRange().getValues();
    const s = new Set();
    raw.slice(1).forEach(r => { if (r[1]) s.add(r[1]+''); if (r[2]) s.add(r[2]+''); });
    return s;
  } catch(e) { return new Set(); }
}

// ════ Xoá bài cũ theo yêu cầu từ app ════
// laterIds: mảng id/link các bài đang được lưu ở "Đọc sau" TRÊN THIẾT BỊ đang gọi (client-side, không có trên Sheet)
// includeLater: false (mặc định) -> giữ lại các bài đó và báo về laterProtectedCount để app hỏi lại người dùng; true -> xoá luôn
function deleteArticlesOlderThan_(days, laterIds, includeLater) {
  return withArticlesLock_(() => {
    try {
      const sheet = safeGetSheet(SHEET_ARTICLES);
      if (!sheet) return {ok:false, error:'Sheet not found'};
      const cutoff = Date.now() - parseInt(days) * 86400000;
      const protectedIds = getHighlightedArticleIds();
      const laterSet = new Set((laterIds||[]).map(x => x+''));
      const rows = readArticleRows_(sheet);
      let deleted = 0, protectedCount = 0, laterProtectedCount = 0;
      const kept = rows.filter(r => {
        const fetched = new Date(r[8]).getTime();
        if (isNaN(fetched) || fetched >= cutoff) return true;
        const id = r[0], link = r[2];
        if (protectedIds.has(id) || protectedIds.has(link)) { protectedCount++; return true; } // Sổ trích dẫn: luôn giữ
        if (!includeLater && (laterSet.has(id) || laterSet.has(link))) { laterProtectedCount++; return true; } // Đọc sau
        deleted++; return false;
      });
      if (deleted) { writeArticleRows_(sheet, kept); refreshArticleCache_(kept); }
      Logger.log('Deleted '+deleted+' articles older than '+days+' days ('+protectedCount+' protected by Highlights, '+laterProtectedCount+' protected by Đọc sau)');
      return {ok:true, deleted, protectedCount, laterProtectedCount};
    } catch(e) {
      Logger.log('deleteArticlesOlderThan error: '+e.message);
      return {ok:false, error:e.message};
    }
  });
}

function getSources(){const s=safeGetSheet(SHEET_CONFIG);if(!s)return getDefaultSources();const r=s.getDataRange().getValues();if(r.length<=1)return getDefaultSources();return r.slice(1).filter(r=>{const a=r[4];return a===true||a==='TRUE'||a==='true'||a===1;}).map(r=>({name:r[0]+'',url:r[1]+'',topic:r[2]+'',topicLabel:r[3]+''})).filter(s=>s.url&&s.topic);}
// Làm sạch ký tự '&' sống (chưa mã hoá thành thực thể XML hợp lệ) trong XML thô trước khi parse — nguyên nhân phổ
// biến gây lỗi "SAXParseException: reference to entity ... must end with ';'" ở các feed RSS viết không chuẩn
// (VD: "R&D" hoặc "&london" thay vì "&amp;D"/"&amp;london"). Chỉ escape các '&' KHÔNG phải mở đầu 1 thực thể hợp lệ
// sẵn có (&amp; &lt; &gt; &quot; &apos; hoặc dạng số &#123; / &#x1F;), để không escape nhầm 2 lần các thực thể đã đúng.
// FIX: mở rộng hàm làm sạch XML — trước đây chỉ xử lý dấu "&" chưa escape, giờ thêm 2 việc: (1) tự đóng các thẻ
// HTML5 (meta/hr/br/img/link/input) thiếu dấu "/" tự đóng — nguyên nhân lỗi "The element type X must be terminated
// by the matching end-tag" khi nguồn (VD Cafef, Thanh Niên) nhúng HTML thô không bọc CDATA trong <description>.
// (2) bỏ ký tự/khoảng trắng thừa TRƯỚC khai báo XML hoặc thẻ gốc — nguyên nhân lỗi "Content is not allowed in
// prolog" khi nguồn (VD VnExpress) trả về kèm BOM hoặc ký tự lạ trước "<?xml".
function sanitizeXmlAmpersands(xml){
  xml=xml.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#[0-9]+;|#x[0-9a-fA-F]+;)/gi,'&amp;');
  xml=xml.replace(/<(meta|hr|br|img)((?:\s+[a-zA-Z0-9:_-]+(?:=(?:"[^"]*"|'[^']*'))?)*)\s*>/gi,function(m,tag,attrs){
    return attrs.trim().endsWith('/')?m:'<'+tag+attrs+'/>';
  });
  const firstTagIdx=xml.search(/<[a-zA-Z?]/);
  if(firstTagIdx>0)xml=xml.slice(firstTagIdx);
  return xml;
}
function fetchRSS(url){
  let res;
  let attempt=0;
  while(true){
    try{
      res=UrlFetchApp.fetch(url,{muteHttpExceptions:true,headers:{'User-Agent':'Mozilla/5.0 (compatible; Googlebot/2.1)'}});
      break;
    }catch(e){
      attempt++;
      // FIX: tăng từ 1 lên 2 lần thử lại cho lỗi mạng thoáng qua (VD "Address unavailable") — đã xác minh trực tiếp
      // nhiều feed báo lỗi này vẫn hoạt động bình thường khi truy cập lại, nên nhiều khả năng là trục trặc tạm thời
      // phía kết nối chứ không phải feed hỏng thật. 1 lần thử lại đôi khi vẫn chưa đủ nếu trục trặc kéo dài hơn.
      if(attempt>2)throw e;
      Utilities.sleep(800*attempt); // 800ms rồi 1600ms — chờ tăng dần giữa các lần thử
    }
  }
  // FIX: kiểm tra mã HTTP TRƯỚC khi parse XML — trước đây không kiểm tra, nếu trang trả về lỗi (403 chặn bot,
  // 429 quá tải, 500...) dạng trang HTML thì vẫn cố đưa vào XmlService.parse(), gây lỗi SAXParseException khó hiểu
  // ("Content is not allowed in prolog"...) thay vì báo rõ ràng mã lỗi HTTP thật sự.
  const code=res.getResponseCode();
  if(code!==200)throw new Error('HTTP '+code+' khi tải RSS');
  return parseRSSText_(res.getContentText());
}
function parseRSSText_(text){
  const root=XmlService.parse(sanitizeXmlAmpersands(text)).getRootElement();
  const ns=root.getNamespace();const ch=root.getChildren('channel',ns)[0]||root;let items=ch.getChildren('item',ns).length>0?ch.getChildren('item',ns):root.getChildren('entry',ns);if(!items.length)items=root.getChildren('item',ns); /* RSS 1.0/RDF: item nằm ngang hàng channel */return items.map(it=>({title:decodeHE((it.getChildText('title',ns)||'').replace(/<[^>]+>/g,'').trim()),link:getLinkFromItem(it,ns),description:decodeHE((it.getChildText('description',ns)||it.getChildText('summary',ns)||'').replace(/<[^>]+>/g,'').substring(0,280).trim()),pubDate:it.getChildText('pubDate',ns)||it.getChildText('published',ns)||new Date().toISOString(),imageUrl:getItemImage(it,ns)}));
}
function getLinkFromItem(item,ns){const t=(item.getChildText('link',ns)||'').trim();if(t)return t;try{const l=item.getChild('link',ns);if(l){const h=l.getAttribute('href');if(h)return h.getValue();}}catch(e){}return'';}
function getItemImage(item,ns){try{const e=item.getChild('enclosure',ns);if(e){const t=(e.getAttribute('type')||{getValue:()=>''}).getValue();if(t.startsWith('image')){const u=(e.getAttribute('url')||{getValue:()=>''}).getValue();if(u)return u;}}}catch(e){}try{const m=XmlService.getNamespace('http://search.yahoo.com/mrss/');const t=item.getChild('thumbnail',m);if(t){const u=t.getAttribute('url');if(u)return u.getValue();}const c=item.getChild('content',m);if(c){const u=c.getAttribute('url');if(u)return u.getValue();}}catch(e){}try{const d=item.getChildText('description',ns)||'';const m=d.match(/<img[^>]+src=["']([^"']+)["']/i);if(m&&m[1]&&!m[1].startsWith('data:'))return m[1];}catch(e){}return'';}
function getDefaultSources(){return[{name:'VnExpress CN',url:'https://vnexpress.net/rss/khoa-hoc-cong-nghe.rss',topic:'congnghe',topicLabel:'🖥️ Công Nghệ'},{name:'GenK',url:'https://genk.vn/rss.gk',topic:'congnghe',topicLabel:'🖥️ Công Nghệ'},{name:'TechCrunch',url:'https://techcrunch.com/feed/',topic:'congnghe',topicLabel:'🖥️ Công Nghệ'},{name:'VnExpress KD',url:'https://vnexpress.net/rss/kinh-doanh.rss',topic:'taichinh',topicLabel:'💰 Tài Chính'},{name:'CafeF',url:'https://cafef.vn/rss/home.rss',topic:'taichinh',topicLabel:'💰 Tài Chính'},{name:'VnExpress',url:'https://vnexpress.net/rss/tin-moi-nhat.rss',topic:'tonghop',topicLabel:'🌍 Tổng Hợp'},{name:'Dân Trí',url:'https://dantri.com.vn/rss/home.rss',topic:'tonghop',topicLabel:'🌍 Tổng Hợp'},{name:'Thanh Niên',url:'https://thanhnien.vn/rss/home.rss',topic:'tonghop',topicLabel:'🌍 Tổng Hợp'}];}

// ============================================================
// Content Extraction v5
// ============================================================
function extractTitle(html){let m=html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)||html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);if(m)return decodeHE(m[1]);m=html.match(/<title[^>]*>([^<]+)<\/title>/i);if(m)return decodeHE(m[1].split(/[|\-–]/)[0].trim());m=html.match(/<h1[^>]*>([^<]+)<\/h1>/i);return m?decodeHE(m[1]):'Bài viết';}

// ── Tinh Tế (forum Next.js) — nội dung nằm trong JSON __NEXT_DATA__, không phải HTML thẻ p thông thường ──
function extractTinhTeContent(html){
  try{
    const m=/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    if(!m)return null;
    let data;
    try{data=JSON.parse(m[1]);}catch(e){return null;}
    const jobs=data&&data.props&&data.props.pageProps&&data.props.pageProps.apiData&&data.props.pageProps.apiData.jobs;
    if(!jobs)return null;
    // Bài viết gốc luôn là POST ĐẦU TIÊN của thread (posts[0]) — các post sau là bình luận của người đọc khác,
    // xác nhận qua khảo sát thật: posts[0].poster_username khớp tác giả bài viết, posts[1+] là người bình luận khác.
    let post=null;
    for(const jobId in jobs){
      const posts=jobs[jobId]&&jobs[jobId].posts;
      if(posts&&posts.length&&posts[0]&&posts[0].post_body){post=posts[0];break;}
    }
    if(!post)return null;
    // Bảng ánh xạ attachment_id -> URL ảnh thật — post_body chỉ ghi số ID trong [ATTACH=full]ID[/ATTACH], phải tra
    // ngược qua post.attachments để lấy đúng link ảnh thật (links.permalink), không thể suy ra URL từ ID trực tiếp.
    const attMap={};
    (post.attachments||[]).forEach(function(a){
      if(a&&a.attachment_id&&a.links&&a.links.permalink)attMap[a.attachment_id]=a.links.permalink;
    });
    return bbcodeToHtml(post.post_body,attMap);
  }catch(e){Logger.log('extractTinhTeContent: '+e.message);return null;}
}
// Chuyển markup BBCode riêng của Tinh Tế ([H2]/[I]/[B]/[ATTACH=full]ID[/ATTACH]/[MEDIA=youtube]...) sang HTML chuẩn.
function bbcodeToHtml(text,attMap){
  let t=text||'';
  t=t.replace(/\[ATTACH=full\](\d+)\[\/ATTACH\]/g,function(_,id){
    const url=attMap[id];
    return url?'<img src="'+url+'">':'';
  });
  t=t.replace(/\[MEDIA=youtube\]([\w-]+)\[\/MEDIA\]/g,function(_,vid){
    return '<p>[Video YouTube: https://www.youtube.com/watch?v='+vid+']</p>';
  });
  t=t.replace(/\[H2\]([\s\S]*?)\[\/H2\]/g,'<h2>$1</h2>');
  t=t.replace(/\[H3\]([\s\S]*?)\[\/H3\]/g,'<h3>$1</h3>');
  t=t.replace(/\[B\]([\s\S]*?)\[\/B\]/g,'<strong>$1</strong>');
  t=t.replace(/\[I\]([\s\S]*?)\[\/I\]/g,'<em>$1</em>');
  t=t.replace(/\[U\]([\s\S]*?)\[\/U\]/g,'<u>$1</u>');
  // Chia đoạn theo dòng trống — mỗi khối còn lại bọc <p>, trừ khối đã là thẻ khối sẵn (<h2>/<h3>/<img>)
  const blocks=t.split(/\n\s*\n+/).map(function(s){return s.trim();}).filter(Boolean);
  return blocks.map(function(b){
    if(/^<h[23]>/.test(b)||/^<img/.test(b))return b;
    return '<p>'+b.replace(/\n/g,' ')+'</p>';
  }).join('');
}
function extractContent(html,url,title){
  // FIX: Tinh Tế (tinhte.vn) là forum dạng Next.js — nội dung bài viết KHÔNG nằm trong HTML thẻ <p> thông thường
  // như mọi nguồn khác, mà nằm trong JSON __NEXT_DATA__ nhúng sẵn (dùng để React hydrate phía client). Khảo sát
  // HTML thật cho thấy bài viết gốc là post ĐẦU TIÊN trong thread (posts[0].post_body), các post sau là bình luận.
  // post_body dùng markup BBCode riêng ([H2]/[I]/[ATTACH=full]ID[/ATTACH]...), không phải HTML — phải xử lý riêng
  // hoàn toàn, không thể dùng chung cơ chế dò contentM/data-check-position/article/main bên dưới cho site khác.
  if(url&&url.indexOf('tinhte.vn')>=0){
    const tt=extractTinhTeContent(html);
    if(tt)return tt;
    // Rơi về cơ chế chung bên dưới nếu vì lý do gì đó không tìm/parse được __NEXT_DATA__ (VD site đổi cấu trúc)
  }
  let c=html.replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'').replace(/<nav[\s\S]*?<\/nav>/gi,'').replace(/<header[\s\S]*?<\/header>/gi,'').replace(/<footer[\s\S]*?<\/footer>/gi,'').replace(/<aside[\s\S]*?<\/aside>/gi,'').replace(/<!--[\s\S]*?-->/g,'');
  // FIX QUAN TRỌNG: khảo sát HTML thật của Tuổi Trẻ phát hiện marker "data-check-position="body_start"/"body_end""
  // do CMS tự chèn để đánh dấu CHÍNH XÁC ranh giới bài viết thật (không phải suy đoán) — đáng tin hơn hẳn việc dò theo
  // class="detail-cmain" ở dưới, vì class đó thực ra bọc CẢ vùng ngoài ranh giới bài viết (hộp tác giả, tặng sao,
  // tin liên quan cuối trang, đăng ký newsletter — toàn bộ những thứ đã từng phải xử lý bằng quy tắc cắt mù trước đây).
  // Ưu tiên dùng marker này trước, chỉ rơi về các cách dò cũ khi trang không có marker (site khác ngoài Tuổi Trẻ).
  let bodyFromMarker='';
  {
   // FIX: khảo sát thêm HTML thật của GenK cho thấy marker này dùng TIỀN TỐ RIÊNG theo từng site trong cùng 1 họ CMS
   // (VD GenK: "genk_body_start"/"genk_body_end", Tuổi Trẻ: "body_start"/"body_end" không tiền tố) — đổi từ so khớp
   // chuỗi con chính xác sang regex chấp nhận MỌI tiền tố, miễn kết thúc đúng bằng "body_start"/"body_end".
   const bsM=/data-check-position="[^"]*body_start"/.exec(c),beM=/data-check-position="[^"]*body_end"/.exec(c);
   const bsAttr=bsM?bsM.index:-1,beAttr=beM?beM.index:-1;
   if(bsAttr>=0&&beAttr>bsAttr){
     // Marker luôn là 1 <div> rỗng tự đóng ngay lập tức (<div data-check-position="body_start"></div>) — lấy đúng
     // vị trí NGAY SAU thẻ đóng </div> của marker mở đầu, và NGAY TRƯỚC dấu '<' mở thẻ <div> của marker kết thúc,
     // để không lẫn text thuộc tính "data-check-position=..." của chính 2 marker vào đầu/cuối nội dung trích xuất.
     const startCloseTag=c.indexOf('</div>',bsAttr);
     const bs=startCloseTag>=0?startCloseTag+6:bsAttr;
     let be=beAttr;while(be>0&&c[be]!=='<')be--;
     if(bs<be){
       let seg=c.substring(bs,be);
       // Đối chiếu với bản gốc (file mẫu người dùng gửi) cho thấy đoạn "sapo" (tóm tắt dẫn nhập đầu bài) nằm
       // NGOÀI vùng body_start/body_end (ngay trước đó), nên phải ghép riêng kẻo mất mất đoạn dẫn đầu bài.
       let sp=c.indexOf('detail-sapo');
       if(sp>=0&&sp<bs){let ts=sp;while(ts>0&&c[ts]!=='<')ts--;const sapoTag=c.substring(ts,c.indexOf('</p>',ts)+4);if(sapoTag&&sapoTag.length<2000)seg=sapoTag+seg;}
       if(seg.replace(/<[^>]+>/g,'').trim().length>300)bodyFromMarker=seg;
     }
   }}

  // FIX: thêm marker cho The Guardian — khảo sát HTML thật cho thấy khối nội dung chính nằm trong
  // class="article-body-commercial-selector" (xác nhận CHỈ xuất hiện đúng 1 lần/trang, không lặp lại ở nơi khác),
  // ngoài ra Guardian còn có thuộc tính data-gu-name="body" bao ngoài — thêm cả 2 để dự phòng khi 1 trong 2 đổi tên.
  const contentM=[
    // FIX: The Verge — mỗi đoạn văn bọc RIÊNG LẺ trong div class lặp lại theo từng đoạn (duet--article--article-
    // body-component). Marker này PHẢI đứng trước class="article-body" bên dưới — vì class="article-body" dùng
    // regex \b...\b (cho phép nhiều class) vô tình khớp NHẦM vào bên trong tên class "duet--article--article-body-
    // component" (dấu gạch ngang cũng được coi là ranh giới từ trong regex), khớp trúng marker sai và dừng ở đúng
    // đoạn văn đầu tiên. id="zephr-anchor" là container CHA bọc trọn tất cả các khối đoạn văn lặp lại đó.
    'id="zephr-anchor',
    // 2026-12: VnEconomy — thân bài nằm trong <main id="article-editor" data-field="body"> (vùng ngoài có cả tin liên quan)
    'id="article-editor"',
    'class="detail-cmain"','class="detail__cmain"','class="content-detail"','class="article__body"','class="article-body"','class="article-content"','id="abody"','id="article-body"','id="content-body"','class="fck_detail"','class="fck-detail"','class="story-body"','class="entry-content"','class="post-content"','class="news-content"','class="news-body"','class="singular-content"','class="maincontent"','itemprop="articleBody"','class="main-content"','class="article-body-commercial-selector"','data-gu-name="body"'];
  // Tìm vị trí khớp của 1 marker trong contentM: với marker dạng class="xxx", so khớp theo TỪNG TOKEN riêng lẻ trong
  // thuộc tính class="..." (dùng ranh giới từ \b) — vì thực tế HTML gần như luôn có NHIỀU class trên cùng 1 thẻ
  // (VD TechCrunch: class="entry-content wp-block-post-content is-layout-constrained..."), nên đòi khớp đúng y chang
  // cả chuỗi 'class="entry-content"' (dấu ngoặc kép đóng ngay sau) sẽ trượt gần như luôn luôn. Marker dạng id=/itemprop=
  // giữ nguyên cách so khớp chuỗi con cũ vì các thuộc tính đó hiếm khi có nhiều giá trị cùng lúc.
  function findContentMarker(mk){
    if(mk.indexOf('class="')!==0)return c.indexOf(mk);
    const cls=mk.slice(7,-1).replace(/[-/\\^$*+?.()|[\]{}]/g,'\\$&');
    const re=new RegExp('class=["\'][^"\']*\\b'+cls+'\\b[^"\']*["\']','i');
    const rm=re.exec(c);
    return rm?rm.index:-1;
  }
  let body=bodyFromMarker;
  if(!body)for(let i=0;i<contentM.length;i++){const mi=findContentMarker(contentM[i]);if(mi<0)continue;let ts=mi;while(ts>0&&c[ts]!=='<')ts--;const b=extractBounded(c,ts);if(b.replace(/<[^>]+>/g,'').trim().length>300){body=b;break;}}
  if(!body){const ai=c.search(/<article[^>]*>/i);if(ai>=0){const b=extractBounded(c,ai);if(b.replace(/<[^>]+>/g,'').trim().length>300)body=b;}}
  if(!body){const mi=c.search(/<main[^>]*>/i);if(mi>=0)body=extractBounded(c,mi);}
  if(!body)body=c;

  // FIX QUAN TRỌNG (tái cấu trúc): TỪ ĐÂY TRỞ ĐI, giới hạn `c` lại thành vùng nội dung đã chọn (`body`) TRƯỚC KHI
  // chạy dọn rác theo marker — trước đây dọn rác chạy trên TOÀN BỘ trang, khảo sát HTML thật của BBC phát hiện marker
  // "ActionsContainerStyled" xuất hiện 2 lần trên trang (1 lần đúng vị trí cần xoá trong <article>, 1 lần khác ở 1
  // card "tin liên quan" nằm NGOÀI <article>) — do luôn tìm thấy lần xuất hiện ĐẦU TIÊN trong toàn trang nên xoá
  // nhầm vùng ngoài bài, có nguy cơ ăn lan vào đầu vùng nội dung thật. Giới hạn phạm vi trước sẽ loại bỏ hẳn lỗi này.
  c=body;
  // FIX: mở rộng danh sách thẻ được coi là "an toàn để xoá" — trước đây chỉ nhận div/section/ul/ol, nhưng một số
  // site (VD Tuổi Trẻ) nhúng cả khối "tin liên quan" (thumbnail + tiêu đề bài khác) gọn trong 1 thẻ <a>/<figure>/<article>
  // dẫn đến các marker class="..." tương ứng bị bỏ qua vì thẻ bao ngoài không khớp danh sách cũ.
  const noiseTags=['div','section','ul','ol','a','figure','article','button','span'];
  // Xoá 1 khối HTML bao quanh vị trí xuất hiện của `marker` (tìm theo chuỗi con bất kỳ trong HTML thô — có thể là
  // class="...", type="...", hoặc text hiển thị) — lùi về thẻ mở gần nhất thuộc noiseTags, dùng extractBounded() để
  // xoá đúng theo cặp thẻ mở/đóng thật (an toàn với thẻ lồng nhau bên trong), CHỈ xoá nếu nội dung CHỮ (không tính
  // thẻ HTML) bên trong dưới 1500 ký tự — widget quảng cáo/liên quan luôn ngắn, nội dung bài thật luôn dài hơn
  // nhiều, ngưỡng này bảo vệ khỏi xoá nhầm. Gộp logic dùng chung thay vì lặp lại y hệt cho từng marker riêng lẻ.
  function removeByMarker(marker){
    let idx=c.indexOf(marker),s=0;
    while(idx>=0&&s++<12){
      let ts=idx;while(ts>0&&c[ts]!=='<')ts--;
      const tm=c.substring(ts).match(/^<([a-zA-Z][a-zA-Z0-9]*)/);
      if(!tm){idx=c.indexOf(marker,idx+1);continue;}
      const tn=tm[1].toLowerCase();
      if(noiseTags.indexOf(tn)<0){idx=c.indexOf(marker,idx+1);continue;}
      const b=extractBounded(c,ts);
      if(b.replace(/<[^>]+>/g,'').trim().length<1500){c=c.substring(0,ts)+' '+c.substring(ts+b.length);idx=c.indexOf(marker);}
      else{idx=c.indexOf(marker,idx+marker.length);}
    }
  }
  const noiseM=['class="related','class="recommend','class="more-news','class="box-tinlienquan','class="article-relate','class="tags','class="social','class="share','class="comment','id="comment','class="author-box','class="advertisement','class="ads','id="ads','class="sidebar','class="widget','class="breadcrumb','class="tag-list','class="author','class="avatar','class="reporter','itemprop="author','rel="author','class="byline','class="writer','class="journalist',
    // FIX: khảo sát trực tiếp HTML thật của Tuổi Trẻ (file .htm người dùng gửi trực tiếp) — khối "tin liên quan"
    // nhúng giữa bài dùng thuộc tính CMS riêng, KHÔNG PHẢI class="box-tinlienquan" như suy đoán trước đây:
    // - type="RelatedNewsBox": danh sách nhiều bài liên quan (hiển thị kèm heading "TIN LIÊN QUAN")
    // - type="RelatedOneNews": thẻ 1 bài liên quan dạng ảnh+tiêu đề+tóm tắt, chèn ngay giữa đoạn văn, không xuống dòng
    //   trước đoạn văn thật kế tiếp — đây chính là nguồn gốc dạng rác "...- Ảnh 6.<tiêu đề bài khác>" đã gặp trước đó.
    'type="RelatedNewsBox','type="RelatedOneNews',
    // FIX: hộp tác giả cuối bài ("Trở lại chủ đề" + tên tác giả) và nút "Đọc tiếp/Về trang Chủ đề" ẩn (class có
    // "d-none" — vốn bị CSS ẩn đi trên trang thật, nhưng UrlFetchApp không chạy CSS nên bị lộ ra) — tên class thật
    // khảo sát được là "box-author-detail"/"detail-author-bot"/"box-return-thread"/"readmore-body-box", không phải
    // "author-box" như phỏng đoán ban đầu.
    'class="box-author-detail','class="detail-author-bot','class="box-return-thread','class="readmore-body-box',
    // FIX: khảo sát HTML thật của BBC — danh sách bài liên quan (data-component="links-block") và danh sách tag
    // chủ đề (data-component="tag-list-block") luôn nằm ở cuối bài, không phải nội dung thật. Cụm nút
    // Share/Save/"Add as preferred on Google" nằm trong class có tiền tố ổn định "ActionsContainerStyled" (chỉ hậu
    // tố hash "sc-XXXXX" phía sau đổi theo mỗi lần BBC build lại trang, nên chỉ khớp theo phần tên ổn định này).
    'data-component="links-block','data-component="tag-list-block','ActionsContainerStyled',
    // FIX: BBC tiếng Việt (bbc.com/vietnamese) dùng CMS khác hẳn bản tiếng Anh (React CSS-in-JS, class dạng hash
    // "css-xxxxxx" không ổn định, không có data-component/ActionsContainerStyled). Widget "Đọc nhiều nhất" chèn
    // GIỮA bài dùng data-e2e="recommendations-heading" — khác với widget "Most Read" cuối trang (data-testid=
    // "most-read") vốn đã tự động nằm ngoài phạm vi trích xuất sẵn (nằm sau thẻ đóng </main>).
    'data-e2e="recommendations-heading',
    // FIX: The Verge — khối "Follow topics and authors" cuối bài. Thử dùng chữ literal trước nhưng chữ đó nằm BÊN
    // TRONG thẻ <strong> (không có trong noiseTags), backward-scan gặp </strong> (không khớp regex thẻ mở vì có
    // dấu / ) nên bị bỏ qua hoàn toàn. Đổi sang dùng class bọc NGOÀI cùng (div, có trong noiseTags) — dù là class
    // dạng hash (dễ đổi khi site build lại) nhưng hoạt động đúng ngay, chấp nhận có thể cần cập nhật lại sau này.
    'class="tly2fw0',
    // 2026-12 (audit 15 tin đầu): Thanh Niên — popup "Chọn Báo Thanh Niên làm nguồn ưu tiên trên Google (BƯỚC 1/2)"
    // và khung bình luận "Bình luận (0) Gửi bình luận Quan tâm nhất…" lọt vào bài vì class không khớp 'class="comment'.
    'tn-ggr2-popup-overlay','class="gg-s2-tooltip','class="detail__comment','class="box-comment',
    // GenK: khung 'Copy link / Link bài gốc / Lấy link' (giữ lại dòng 'Theo <báo gốc>')
    'content-google-preferred-source','class="btn-copy-link-source','class="link-source-detail','class="popup-source-container'];
  noiseM.forEach(removeByMarker);
  // Fallback theo TEXT hiển thị "TIN LIÊN QUAN" — phòng trường hợp CMS đổi tên thuộc tính type= trong tương lai
  // hoặc một số bài dùng cấu trúc khác không có thuộc tính trên.
  removeByMarker('TIN LIÊN QUAN');
  // FIX: nút "View image in fullscreen" của Guardian — nhãn ẩn cho nút phóng to ảnh, lặp lại ở mỗi ảnh trong bài,
  // không phải nội dung thật. Nằm trong thẻ <button> nên cần noiseTags đã bổ sung 'button' ở trên.
  removeByMarker('View image in fullscreen');
  body=c;
  body=decodeHE(body); // FIX: giải mã entity số (VD: &#224; -> à) sớm, để các bước so khớp/lọc phía sau hoạt động đúng trên text đã giải mã

  // Lọc theo các đoạn "rác" người dùng đã tự đánh dấu khi đọc bài từ domain này trước đây (học dần theo thời gian,
  // bù cho việc mỗi trang có cấu trúc HTML khác nhau nên không thể lường trước hết bằng noiseM cố định ở trên).
  // FIX QUAN TRỌNG: mẫu lưu lại là TEXT THUẦN người dùng bôi đen trên trình duyệt (không có thẻ HTML), nhưng ở bước
  // này `body` VẪN CÒN NGUYÊN THẺ HTML (chưa bóc tách) — nếu đoạn văn người dùng chọn trải dài qua NHIỀU phần tử
  // (VD: 1 đoạn <p> + 1 nút <button> + 1 đoạn <p> khác, như widget "Subscribe newsletter" của TechCrunch), so khớp
  // NGUYÊN VĂN sẽ KHÔNG BAO GIỜ khớp được vì giữa các từ còn xen thẻ HTML mà bản text không có. Trước đây do vậy lưu
  // được (client/server chỉ so sánh text thuần với nhau) nhưng lọc không có tác dụng gì khi đọc bài mới. Sửa: tách
  // mẫu theo từng từ, cho phép thẻ HTML/khoảng trắng xen giữa (độ dài giới hạn để tránh khớp lan sang nội dung thật).
  const domain=getDomainFromUrl(url);
  const learnedPatterns=getSourceNoisePatterns()[domain]||[];
  learnedPatterns.filter(p=>p.indexOf('img:')!==0).forEach(p=>{
    try{
      const words=p.trim().split(/\s+/).filter(w=>w.length>0).map(escapeRegExpLiteral);
      if(!words.length)return;
      const looseRegex=new RegExp(words.join('[\\s\\S]{0,60}?'),'gi');
      body=body.replace(looseRegex,'');
    }catch(e){}
  });

  // FIX: bỏ các <ul>/<ol> mà TOÀN BỘ <li> bên trong đều rỗng — đây thường là widget "Đọc nhanh"/ticker
  // được React/Vue render phía client, nên khi lấy HTML thô từ server chỉ còn lại khung <li></li> trống.
  // Gặp nhiều ở CafeF và các trang tài chính có widget dạng này, gây ra bài đọc toàn dấu chấm đầu dòng rỗng.
  body=body.replace(/<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi,function(m,tag,inner){
    const items=inner.match(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)||[];
    if(!items.length)return m;
    const hasContent=items.some(li=>li.replace(/<[^>]+>/g,'').trim().length>2);
    return hasContent?m:'';
  });
  // FIX: bỏ thanh widget "Bảng giá điện tử / Danh mục đầu tư / Đổi mật khẩu / MỚI NHẤT! Đọc nhanh >>" —
  // xuất hiện trên hầu hết trang CafeF (thanh điều hướng bảng giá chứng khoán + ticker tin nóng), không phải nội dung bài.
  body=body.replace(/Bảng giá điện tử[\s\S]{0,400}?Đọc nhanh\s*>>/gi,'');
  // 2026-12: BBC Tiếng Việt — bỏ dòng ghi nguồn ảnh "Nguồn hình ảnh, XYZ" và dòng meta lặp "Được đăng … Thời gian đọc: N phút"
  // (app đã tự hiện giờ đăng + thời gian đọc ở đầu bài). Cụm từ rất đặc thù nên không lo lọc nhầm nội dung thật.
  if(/(^|\.)bbc\.(com|co\.uk)$/i.test(domain)){
    body=body.replace(/Nguồn hình ảnh\s*,?[^<]{0,80}/gi,'')
             .replace(/Được đăng[\s\S]{0,160}?Thời gian đọc\s*:?\s*\d+\s*phút/gi,'');
  }

  body=body
    .replace(/Chịu trách nhiệm[\s\S]{0,400}?(?=<|$)/gi,'')
    .replace(/Giấy phép[\s\S]{0,300}?(?=<|$)/gi,'')
    .replace(/©\s*Copyright[\s\S]{0,200}?(?=<|$)/gi,'')
    .replace(/Liên hệ quảng cáo[\s\S]{0,200}?(?=<|$)/gi,'')
    .replace(/Vui lòng không sao chép[\s\S]{0,200}?(?=<|$)/gi,'')
    .replace(/Đọc thêm[\s\S]{0,50}?(?=<\/)/gi,'')
    // FIX: bỏ byline dạng "Theo [tác giả] | [ngày] | ... Theo dõi [site] trên [nền tảng]" (VD: CafeBiz, Kenh14...)
    .replace(/Theo\s+[^|<]{2,50}\|[^|<]{2,60}\|[^<]{0,80}Theo\s*dõi[^<]{2,60}\s*trên/gi,'')
    .replace(/Theo\s*dõi[^<]{0,60}\.vn\s*trên/gi,'')
    // FIX: bỏ widget "Copy link/Lấy link" + URL trần + "Cùng chuyên mục...XEM" (thường lặp 2 lần cuối bài, kiểu phunumoi/dulich...)
    // Lưu ý: KHÔNG dùng /i cho "XEM" vì "Xem" (chữ thường) xuất hiện ngay giữa cụm "Xem theo ngày" sẽ bị khớp nhầm làm điểm dừng sai
    // 2026-12: GenK lặp cặp "Copy link Link bài gốc" 2 lần rồi mới tới "Lấy link" — cho phép lặp nhiều cặp.
    .replace(/(?:(?:<[^>]+>|\s)*Copy\s*link(?:<[^>]+>|\s)*Link\s*bài\s*gốc)+(?:<[^>]+>|\s)*(?:Lấy\s*link!?)?/gi,' ')
    .replace(/Chọn Báo Thanh Niên làm nguồn ưu tiên[\s\S]{0,600}?(?=<\/(?:p|div)>|$)/gi,'')
    .replace(/Bình luận\s*\(\d+\)[\s\S]{0,300}?Xem thêm bình luận/gi,'')
    .replace(/Khám phá thêm chủ đề(?:\s|<[^>]+>)*$/gi,'')
    .replace(/Hỗ trợ quảng cáo\s*:?\s*[\d\s.]{6,20}/gi,'')
    // BBC/Guardian (tiếng Anh): nhãn trình phát video, nút chia sẻ, mốc giờ đăng, khung quảng cáo newsletter
    .replace(/To play this video you need to enable JavaScript in your browser\.?/gi,'')
    .replace(/This video can not be played/gi,'')
    .replace(/Share close panel[^<]{0,80}/gi,'')
    .replace(/Copy link\s*About sharing/gi,'')
    .replace(/(?<=>)\s*Published\s+\d+\s+(?:hours?|minutes?|days?)\s+ago\s*(?=<)/gi,'')
    .replace(/skip past newsletter promotion[^<]{0,60}/gi,'')
    .replace(/after newsletter promotion/gi,'')
    // FIX QUAN TRỌNG: trước đây regex này xoá MỌI "http(s)://..." kể cả khi nó nằm trong thuộc tính src="..."/href="...",
    // làm hỏng thẻ <img>/<iframe> phía sau (mất URL ảnh/video) → ảnh trong bài không hiển thị. Dùng negative lookbehind
    // để chỉ xoá URL trần đứng ngoài dấu ngoặc kép/đơn (link dạng text thường lộ ra cuối bài), không đụng vào src/href.
    .replace(/(?<!["'=])https?:\/\/[^\s<]+/g,'')
    .replace(/Cùng chuyên mục[\s\S]{0,3000}?XEM/g,'')
    .replace(/Đáng chú ý(?:\s|<\/?[a-z0-9]+>)*$/gi,'')
    // FIX: rác tiếng Anh từ các nguồn quốc tế mới thêm (VD TechCrunch) — widget đăng ký newsletter,
    // quảng cáo sự kiện/hội nghị (nút "REGISTER NOW"), và khối bài viết liên quan/khác ở cuối bài (Related/Latest in...).
    // Xác định qua khảo sát trực tiếp HTML thật của techcrunch.com, không đoán.
    // FIX QUAN TRỌNG: xoá NGUYÊN THẺ <a class="wp-block-button__link"...>...</a> trước (theo ranh giới thẻ thật,
    // dùng chung cho mọi nút Gutenberg của TechCrunch: "REGISTER NOW", "View Bio", v.v.) — phải đặt TRƯỚC dòng xoá mù
    // theo số ký tự cố định bên dưới. Lý do: dòng xoá mù cắt đúng 1200 ký tự bất kể ranh giới thẻ, nếu điểm cắt rơi
    // vào giữa thẻ <a ...> thì phần "<a" bị ăn mất còn phần thuộc tính (data-destinationLink=, class=, href=...) bị
    // lộ ra ngoài thành text thô — đây chính là bug đã gặp với nút "View Bio" không có ảnh Event Logo phía trước.
    .replace(/<a\b[^>]*\bclass=["'][^"']*wp-block-button__link[^"']*["'][^>]*>[\s\S]*?<\/a>/gi,'')
    // FIX: bo lại theo ranh giới thật "...Privacy Notice ." (điểm kết widget đăng ký newsletter luôn cố định) thay vì
    // cắt mù đúng 1200 ký tự — cắt mù từng làm lộ thuộc tính HTML ra ngoài nếu điểm cắt rơi giữa 1 thẻ khác phía sau.
    .replace(/Subscribe for the industry[\s\S]{0,1500}?Privacy Notice\s*\.?/gi,'')
    // FIX: thêm khối widget newsletter dạng 2 (khảo sát trực tiếp qua bộ bài mẫu TechCrunch) — bắt đầu bằng tiêu đề
    // "Newsletters" (kèm nút "More" và ô chọn ẩn bị lộ thuộc tính do lỗi tương tự ở trên), kết thúc cùng mốc "Privacy Notice ."
    .replace(/Newsletters[\s\S]{0,1500}?Privacy Notice\s*\.?/gi,'')
    .replace(/<img[^>]*alt=["']Event Logo["'][^>]*>[\s\S]{0,700}?REGISTER NOW/gi,'')
    // FIX: rác từ Ars Technica — khảo sát trực tiếp qua bộ bài mẫu.
    // (1) Thanh tuỳ chỉnh cỡ chữ/độ rộng "Story Size Small Standard Large Width * ... Learn more Minimize to nav"
    //     xuất hiện ngay đầu mỗi bài, trước nội dung thật — bo theo mốc kết thật "Minimize to nav", không đếm ký tự mù.
    .replace(/Story Size[\s\S]{0,300}?Minimize to nav/gi,'')
    // (2) Số bình luận "234 Comments" ở CUỐI bài — chỉ xoá khi đứng ở vị trí cuối cùng (chỉ còn khoảng trắng/thẻ
    //     đóng phía sau), để không xoá nhầm nếu cụm "X Comments" tình cờ xuất hiện giữa nội dung thật.
    .replace(/\d+\s*Comments?(?:\s|<\/?[a-z0-9]+>)*$/gi,'')
    // FIX: thêm "Most Popular" vào danh sách heading đánh dấu điểm cắt cuối bài — khảo sát bộ bài mẫu cho thấy
    // TechCrunch dùng heading "Most Popular" (không phải "Related"/"Latest in") cho khối liệt kê bài + tên tác giả ở cuối trang,
    // trước đây không khớp mẫu nào nên lọt nguyên khối ra ngoài bài đọc.
    .replace(/<h[1-6][^>]*>[\s\S]{0,60}?(Related|Latest in\s+[\s\S]{0,30}?|Most Popular)[\s\S]{0,60}?<\/h[1-6]>[\s\S]*$/i,'')
    // FIX: rác từ Tuổi Trẻ — khảo sát trực tiếp qua bộ bài mẫu (4/4 bài đều khớp giống hệt nhau).
    // Toàn bộ khối footer "Tặng sao cho bài viết" (widget tặng sao ảo) + "Quay lại bài viết Chủ đề:..." +
    // "Tin liên quan" (danh sách bài khác) + "Tuổi Trẻ Online Newsletters...Đăng ký" luôn bắt đầu bằng đúng cụm cố định
    // "tiếp Về trang Chủ đề" và không còn nội dung bài thật nào sau đó — an toàn khi cắt từ mốc này đến hết bài.
    .replace(/tiếp\s+Về\s+trang\s+Chủ\s+đề[\s\S]*$/gi,'')
    .replace(/<[^>]+>\s*In Brief\s*<\/[^>]+>/gi,'')
    .replace(/Image Credits?:[\s\S]{0,150}?(?=<|$)/gi,'')
    // FIX: rác tiếng Anh từ BBC — CHƯA khảo sát trực tiếp được HTML thật (bbc.co.uk chặn fetch từ môi trường này),
    // nên các mẫu dưới đây dựa trên quy ước hiển thị đã ổn định nhiều năm của BBC News (không phải suy đoán tuỳ tiện,
    // nhưng độ tin cậy thấp hơn các mẫu CafeF/TechCrunch đã kiểm chứng trực tiếp). Nếu vẫn còn rác, gửi ảnh chụp cụ thể để tinh chỉnh thêm.
    .replace(/Image source,\s*[^<\n]{2,40}(?=<|$)/gi,'')
    .replace(/Image caption,\s*[\s\S]{0,200}?(?=<)/gi,'')
    .replace(/<[^>]+>\s*Related Topics\s*<\/[^>]+>[\s\S]*$/i,'')
    .replace(/<[^>]+>\s*Watch:?\s*<\/[^>]+>/gi,'')
    .replace(/Sign up for our[\s\S]{0,400}?(?=<|$)/gi,'')
    .replace(/Follow BBC[\s\S]{0,150}?(?=<|$)/gi,'');

  // FIX: bỏ ảnh banner "Google News" / avatar tác giả / logo mạng xã hội không thuộc nội dung bài
  // + ảnh người dùng tự đánh dấu là rác (logo/avatar lặp lại) qua nút "Đánh dấu ảnh này là rác" trong bài đọc.
  const learnedImagePatterns=learnedPatterns.filter(p=>p.indexOf('img:')===0).map(p=>p.substring(4));
  body=body.replace(/<img([^>]+)>/gi,m=>{
    const alt=(m.match(/alt=["']([^"']*?)["']/i)||[])[1]||'';
    const s=extractImgSrc(m,url);
    if(!s||s.startsWith('data:')||s.length<10)return'';
    if(/google\s*news/i.test(alt)||/google.?news/i.test(s)||/gnews/i.test(s))return'';
    if(/avatar/i.test(alt)||/avatar/i.test(s)||/avatar/i.test(m))return'';
    if(/tac-gia|author-img|authorimg|author-avt|profile-pic|user-avatar|default-avatar|no-avatar|blank-avatar/i.test(m))return'';
    if(learnedImagePatterns.indexOf(s)>=0)return''; // khớp đúng URL ảnh đã đánh dấu rác trước đây từ domain này
    if(/static\.mediacdn\.vn\/[^\/]+\/[^\/]+\.(?:png|svg|gif)$/i.test(s))return''; // icon giao diện (x-x2.png, mail-x2.png…)
    const wm=m.match(/\bwidth=["']?(\d+)/i),hm=m.match(/\bheight=["']?(\d+)/i);
    if(wm&&parseInt(wm[1])<80)return'';
    if(hm&&parseInt(hm[1])<80)return'';
    return'<img src="'+s+'" alt="'+alt+'" loading="lazy" onerror="this.style.display=\'none\'">';
  });
  body=body.replace(/<iframe([^>]+src=["'][^"']*(?:youtube\.com|youtu\.be)[^"']*["'][^>]*)>\s*<\/iframe>/gi,(m,a)=>{const sm=a.match(/src=["']([^"']+)["']/i);if(!sm)return'';let eu=sm[1].replace(/watch\?v=/,'embed/').replace(/youtu\.be\//,'youtube.com/embed/').split('&')[0];return eu.includes('embed/')?'<div class="vw"><iframe src="'+eu+'?rel=0" frameborder="0" allowfullscreen loading="lazy"></iframe></div>':'';});
  // FIX: thêm 'u' (gạch chân) vào danh sách tag giữ lại để giữ đúng định dạng gốc
  const allowed=['p','h1','h2','h3','h4','h5','blockquote','ul','ol','li','strong','em','b','i','u','br','figure','figcaption','table','thead','tbody','tr','td','th'];
  body=body.replace(/<(\/?)([\w]+)[^>]*>/gi,(m,sl,tag)=>{const tl=tag.toLowerCase();if(allowed.indexOf(tl)>=0)return'<'+sl+tl+'>';if(['img','video','iframe','source'].indexOf(tl)>=0)return m;if(tl==='div'&&m.indexOf('vw')>=0)return m;return' ';});
  body=body.replace(/[ \t]{2,}/g,' ').replace(/\n{3,}/g,'\n\n').replace(/<p>\s*<\/p>/g,'').replace(/(<br>\s*){3,}/g,'<br><br>').trim();
  // 2026-12 (audit): rác nằm rải qua nhiều <div>/<span> — chỉ bắt được sau khi đã gỡ các thẻ đó (bước ngay trên).
  body=body
    .replace(/Chọn Báo Thanh Niên làm nguồn ưu tiên[\s\S]{0,160}?Xem(?:\s|<[^>]+>)+hướng(?:\s|<[^>]+>)+dẫn\.?/gi,'')
    .replace(/Share close panel\s*(?:Share page\s*)?(?:Copy link\s*)?(?:About sharing)?/gi,'')
    .replace(/(?:^|\s)Close\s+More (?:from BBC [A-Z][a-z]+|on this story)\.?/g,' ')
    .replace(/Section\s+News(?:\s+Published\s+\d+\s+(?:hours?|minutes?|days?)\s+ago)?/g,'')
    .replace(/Published\s+\d+\s+(?:hours?|minutes?|days?)\s+ago(?=\s*(?:<|$|Share|Image))/gi,'')
    .replace(/<p>\s*<\/p>/g,'').trim();

  // FIX: bỏ heading đầu bài nếu trùng với tiêu đề đã hiển thị ở trên (tránh lặp tiêu đề)
  if(title){
    const normTitle=title.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
    body=body.replace(/^(?:<p>\s*<\/p>\s*)*<(h1|h2|h3)>([^<]*)<\/\1>/i,function(m,tag,txt){
      const normHead=(txt||'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
      if(normHead.length>5&&(normHead===normTitle||normTitle.indexOf(normHead)>=0||normHead.indexOf(normTitle)>=0))return'';
      return m;
    }).trim();
  }

  const isVideoPage=/<video\b|youtube\.com\/embed|class="[^"]*(?:detail__video|VideoPlayer|media-player|video-player)|"@type"\s*:\s*"VideoObject"|og:video|\/videos?\//i.test(html+' '+(url||''));
  const VIDEO_NOTICE='<p class="r-notice">🎬 Đây là bài dạng video, nội dung chính nằm trong video. Nhấn "↗ Gốc" để xem.</p>';
  if((!body||body.replace(/<[^>]+>/g,'').trim().length<100)&&isVideoPage)return (body||'')+VIDEO_NOTICE;
  if(!body||body.replace(/<[^>]+>/g,'').trim().length<100)return'<p class="r-notice">⚠️ Trang này dùng JavaScript để tải nội dung nên không trích xuất tự động được. Vui lòng nhấn "↗ Gốc" để đọc trực tiếp hoặc dùng nút "🤖 Tóm tắt AI" nếu đã cấu hình Gemini.</p>';
  const outHtml=dedupeParagraphs_(body);
  // 2026-12: bài dạng video (Thanh Niên, BBC…) chỉ có vài dòng sapo — báo cho người đọc thay vì để bài cụt.
  const plainLen=outHtml.replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim().length;
  if(plainLen<500&&isVideoPage)return outHtml+VIDEO_NOTICE;
  return outHtml;
}
// 2026-12: bỏ đoạn văn lặp nguyên văn — một số trang (VD Thanh Niên) trả về đoạn sapo 2 lần trong HTML, khiến bài
// đọc hiện trùng đoạn. Chỉ xét đoạn dài ≥40 ký tự để không xoá nhầm dòng ngắn hợp lệ hay lặp (chú thích "ẢNH: ...").
function dedupeParagraphs_(html){
  const seen={};let last='';
  return html.replace(/<(p|h2|h3|h4|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi,(m,tag,inner)=>{
    const key=inner.replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim().toLowerCase();
    if(key.length<40){
      // chú thích ngắn lặp NGAY liền nhau (VD VnExpress in caption 2 lần) → bỏ bản sau; lặp cách xa thì giữ.
      if(key&&key===last)return'';
      last=key;return m;
    }
    last=key;
    if(seen[key])return'';
    seen[key]=1;return m;
  });
}

function extractBounded(c,si){const tm=c.substring(si).match(/^<([a-zA-Z][a-zA-Z0-9]*)/);if(!tm)return c.substring(si,Math.min(si+60000,c.length));const tn=tm[1].toLowerCase(),os='<'+tn,cs='</'+tn+'>';let d=1,pos=si+tn.length+1,mx=50000;while(pos<c.length&&d>0&&mx-->0){const no=c.indexOf(os,pos),nc=c.indexOf(cs,pos);if(nc<0)break;if(no>=0&&no<nc){const ca=c[no+os.length];if(ca===' '||ca==='>'||ca==='\n'||ca==='\t'||ca==='/'||ca==='\r')d++;pos=no+os.length;}else{d--;pos=nc+cs.length;if(d===0)return c.substring(si,pos);}}return c.substring(si,Math.min(si+60000,c.length));}
// Quy URL ảnh về dạng tuyệt đối (nhiều site để src dạng "/images/x.jpg" tương đối — nếu giữ nguyên,
// trình duyệt sẽ hiểu nhầm là tương đối với domain của Apps Script web app, không phải domain bài báo → ảnh vỡ.
// Tự dựng thủ công thay vì dùng class URL (không chắc chắn có sẵn trong V8 runtime của Apps Script).
function resolveUrl(src,baseUrl){
  if(!src)return src;
  if(/^https?:\/\//i.test(src))return src;
  if(src.indexOf('//')===0)return 'https:'+src; // protocol-relative, VD //cdn.site.com/x.jpg
  try{
    const m=(baseUrl||'').match(/^(https?:\/\/[^\/]+)/i);
    const origin=m?m[1]:'';
    if(!origin)return src;
    if(src.charAt(0)==='/')return origin+src; // đường dẫn tuyệt đối trong domain
    const baseNoQuery=(baseUrl||'').split(/[?#]/)[0];
    const dir=baseNoQuery.substring(0,baseNoQuery.lastIndexOf('/')+1);
    return dir+src; // đường dẫn tương đối theo thư mục hiện tại
  }catch(e){ return src; }
}
function extractImgSrc(tag,baseUrl){const lazy=[/\bdata-src=["']([^"']+)["']/i,/\bdata-lazy-src=["']([^"']+)["']/i,/\bdata-original=["']([^"']+)["']/i,/\bdata-lazy=["']([^"']+)["']/i,/\bdata-echo=["']([^"']+)["']/i,/\bdata-srcset=["']([^"',\s]+)/i];for(let i=0;i<lazy.length;i++){const m=tag.match(lazy[i]);if(m&&m[1]&&!m[1].startsWith('data:')&&m[1].startsWith('http'))return m[1].trim();}const m=tag.match(/\bsrc=["']([^"']+)["']/i);if(m&&m[1]&&!m[1].startsWith('data:'))return resolveUrl(m[1].trim(),baseUrl);return'';}
// FIX: bổ sung đầy đủ bộ entity TÊN chuẩn HTML4 Latin-1 (agrave, ecirc, yacute...) — trước đây decodeHE() chỉ xử lý
// entity dạng SỐ (&#224;) và vài entity cố định (&amp; &lt; &gt; &quot; &#39; &nbsp;), bỏ sót toàn bộ nhóm entity TÊN
// mà một số CMS (khảo sát thấy ở GenK) dùng để mã hoá nguyên âm có dấu tiếng Việt thuộc phạm vi Latin-1, khiến chữ
// hiển thị y nguyên dạng "&agrave;" thay vì "à". Kèm thêm các entity kiểu chữ hay gặp (ngoặc kép cong, gạch ngang dài...).
const HTML_NAMED_ENTITIES={agrave:'à',Agrave:'À',aacute:'á',Aacute:'Á',acirc:'â',Acirc:'Â',atilde:'ã',Atilde:'Ã',auml:'ä',Auml:'Ä',aring:'å',Aring:'Å',aelig:'æ',AElig:'Æ',ccedil:'ç',Ccedil:'Ç',egrave:'è',Egrave:'È',eacute:'é',Eacute:'É',ecirc:'ê',Ecirc:'Ê',euml:'ë',Euml:'Ë',igrave:'ì',Igrave:'Ì',iacute:'í',Iacute:'Í',icirc:'î',Icirc:'Î',iuml:'ï',Iuml:'Ï',eth:'ð',ETH:'Ð',ntilde:'ñ',Ntilde:'Ñ',ograve:'ò',Ograve:'Ò',oacute:'ó',Oacute:'Ó',ocirc:'ô',Ocirc:'Ô',otilde:'õ',Otilde:'Õ',ouml:'ö',Ouml:'Ö',oslash:'ø',Oslash:'Ø',ugrave:'ù',Ugrave:'Ù',uacute:'ú',Uacute:'Ú',ucirc:'û',Ucirc:'Û',uuml:'ü',Uuml:'Ü',yacute:'ý',Yacute:'Ý',thorn:'þ',THORN:'Þ',yuml:'ÿ',szlig:'ß',ldquo:'\u201c',rdquo:'\u201d',lsquo:'\u2018',rsquo:'\u2019',hellip:'\u2026',mdash:'\u2014',ndash:'\u2013',trade:'\u2122',copy:'\u00a9',reg:'\u00ae',deg:'\u00b0',plusmn:'\u00b1',times:'\u00d7',divide:'\u00f7',sect:'\u00a7',para:'\u00b6',middot:'\u00b7',laquo:'\u00ab',raquo:'\u00bb',iexcl:'\u00a1',iquest:'\u00bf',euro:'\u20ac',pound:'\u00a3',cent:'\u00a2',yen:'\u00a5'};
function decodeHE(s){
  s=(s||'')
    .replace(/&#(\d+);/g,function(m,dec){try{return String.fromCharCode(parseInt(dec,10));}catch(e){return m;}})
    .replace(/&#x([0-9a-fA-F]+);/g,function(m,hex){try{return String.fromCharCode(parseInt(hex,16));}catch(e){return m;}})
    .replace(/&([a-zA-Z]+);/g,function(m,name){return HTML_NAMED_ENTITIES.hasOwnProperty(name)?HTML_NAMED_ENTITIES[name]:m;})
    .replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&nbsp;/g,' ');
  return s;
}

// ============================================================
// 📡 AI RADAR (2026-12) — bản tin AI: model mới, chính sách, ứng dụng doanh nghiệp & đời sống
// ============================================================
// • Lưu RIÊNG trong sheet "AIRadar". KHÔNG có bất kỳ cơ chế tự xoá nào (không theo ngày, không theo giới hạn số bài,
//   không bị đụng tới bởi dọn dẹp của feed chính). Chỉ xoá khi người dùng bấm xoá trong app.
// • Nguồn cấu hình ở sheet "AIRadarSources" (tự tạo kèm danh sách mặc định, sửa/tắt trực tiếp trong sheet được).
// • Quét kèm lượt lấy tin hằng giờ (nếu còn thời gian) + nút "Quét ngay" trong app.
const SHEET_AI_RADAR='AIRadar';
const SHEET_AI_SOURCES='AIRadarSources';
const AI_RADAR_HEADERS=['id','title','link','description','source','category','score','pubDate','fetchDate','imageUrl','pinned','coverage','lang'];
const AI_RADAR_HOT_SCORE=50;
const AI_RADAR_MAX_AGE_DAYS_ON_SCAN=14; // chỉ NHẬN tin mới trong 14 ngày gần đây khi quét (tránh kéo cả kho lưu trữ của blog) — không liên quan tới xoá

function gnewsUrl_(q,lang){
  return lang==='vi'
    ? 'https://news.google.com/rss/search?q='+encodeURIComponent(q)+'&hl=vi&gl=VN&ceid=VN:vi'
    : 'https://news.google.com/rss/search?q='+encodeURIComponent(q)+'&hl=en-US&gl=US&ceid=US:en';
}
// mode: official = blog chính thức (nhận hết) | ai = chuyên mục AI (nhận hết) | filter = chỉ nhận tin có từ khoá AI | gnews = Google News
function getDefaultAIRadarSources_(){
  return [
    ['OpenAI News','https://openai.com/news/rss.xml','official','en',true,6],
    ['Google AI Blog','https://blog.google/technology/ai/rss/','official','en',true,6],
    ['Google DeepMind','https://deepmind.google/blog/rss.xml','official','en',true,6],
    ['Hugging Face','https://huggingface.co/blog/feed.xml','official','en',true,5],
    ['NVIDIA Blog','https://blogs.nvidia.com/feed/','filter','en',true,5],
    ['TechCrunch AI','https://techcrunch.com/category/artificial-intelligence/feed/','ai','en',true,8],
    ['The Verge AI','https://www.theverge.com/rss/ai-artificial-intelligence/index.xml','ai','en',true,8],
    ['MIT Tech Review AI','https://www.technologyreview.com/topic/artificial-intelligence/feed','ai','en',true,6],
    ['Ars Technica AI','https://arstechnica.com/ai/feed/','ai','en',true,6],
    ['Wired AI','https://www.wired.com/feed/tag/ai/latest/rss','ai','en',true,6],
    ['Google News · Chính sách AI',gnewsUrl_('("AI regulation" OR "AI Act" OR "AI policy" OR "AI law" OR "AI executive order") when:3d','en'),'gnews','en',true,8],
    ['Google News · Model AI mới',gnewsUrl_('(launches OR releases OR unveils OR "new model") (OpenAI OR Anthropic OR Gemini OR Claude OR Llama OR DeepSeek OR Qwen OR Mistral OR Grok) when:2d','en'),'gnews','en',true,8],
    ['Google News · AI doanh nghiệp',gnewsUrl_('("enterprise AI" OR "AI adoption" OR "AI agents" business) when:2d','en'),'gnews','en',true,6],
    ['Google News · Trí tuệ nhân tạo (VN)',gnewsUrl_('"trí tuệ nhân tạo" when:2d','vi'),'gnews','vi',true,8],
    ['Google News · AI cho doanh nghiệp (VN)',gnewsUrl_('AI "doanh nghiệp" when:3d','vi'),'gnews','vi',true,6],
    ['Google News · Luật & chính sách AI (VN)',gnewsUrl_('("luật trí tuệ nhân tạo" OR "quy định về AI" OR "chính sách AI" OR "luật AI") when:7d','vi'),'gnews','vi',true,6],
    ['GenK AI','https://genk.vn/rss/ai.rss','ai','vi',true,6],
    ['VnExpress Số hoá','https://vnexpress.net/rss/so-hoa.rss','filter','vi',true,6]
  ];
}
function setupAIRadarSheets_(){
  const ss=ss_();
  let changed=false;
  // Mỗi bước tự kiểm tra lại — lượt trước có bị ngắt giữa chừng (VD Sheets timeout) thì lượt sau làm tiếp phần còn thiếu
  let sh=ss.getSheetByName(SHEET_AI_RADAR);
  if(!sh){sh=ss.insertSheet(SHEET_AI_RADAR);changed=true;}
  if((sh.getRange(1,1).getValue()+'')!=='id'){
    sh.getRange(1,1,1,AI_RADAR_HEADERS.length).setValues([AI_RADAR_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);changed=true;
  }
  let src=ss.getSheetByName(SHEET_AI_SOURCES);
  if(!src){src=ss.insertSheet(SHEET_AI_SOURCES);changed=true;}
  if(src.getLastRow()<2){
    const defs=getDefaultAIRadarSources_();
    const data=[['Tên nguồn','RSS URL','Kiểu (official/ai/filter/gnews)','Ngôn ngữ','Kích hoạt','Số tin tối đa mỗi lượt']].concat(defs);
    src.getRange(1,1,data.length,6).setValues(data);
    src.getRange(1,1,1,6).setFontWeight('bold');
    src.setFrozenRows(1);
    src.getRange(2,5,defs.length,1).insertCheckboxes();
    changed=true;
  }
  if(changed)SpreadsheetApp.flush();
}
function getAIRadarSources_(){
  const sh=safeGetSheet(SHEET_AI_SOURCES);
  if(!sh)return[];
  return sh.getDataRange().getValues().slice(1).filter(r=>{const a=r[4];return a===true||a==='TRUE'||a==='true'||a===1;})
    .map(r=>({name:r[0]+'',url:(r[1]+'').trim(),mode:(r[2]+'').trim()||'ai',lang:(r[3]+'').trim()||'en',max:parseInt(r[5])||6}))
    .filter(s=>/^https?:\/\//i.test(s.url));
}

// ── Nhận diện tin AI + phân loại ──
// "AI" viết HOA mới tính (chữ "ai" thường trong tiếng Việt nghĩa là "người nào").
const AI_TOPIC_RE_CS=/(^|[^A-Za-z])(AI|A\.I\.|LLMs?|GPT[-‑]?\d[\w.]*|ChatGPT|OpenAI|Anthropic|DeepMind|DeepSeek|Copilot|Gemini|Claude|Llama|Mistral|Qwen|Grok|xAI|Sora|Midjourney|Perplexity)(?![A-Za-z])/;
const AI_TOPIC_RE_CI=/artificial intelligence|machine learning|generative|chatbot|neural network|large language model|AI agent|agentic|trí tuệ nhân tạo|AI tạo sinh|mô hình ngôn ngữ|học máy|trợ lý ảo|tác tử AI/i;
function isAITopic_(text){return AI_TOPIC_RE_CS.test(text)||AI_TOPIC_RE_CI.test(text);}

const AI_CATEGORIES_=[
  {id:'policy',  re:/\b(regulat\w*|AI Act|legislation|lawmakers?|bill|policy|policies|banned?|bans|lawsuits?|sued|sues|court|copyright|government|congress|senate|parliament|EU|FTC|antitrust|executive order|compliance)\b|luật|quy định|nghị định|thông tư|chính sách|cấm|khởi kiện|bị kiện|bản quyền|quản lý nhà nước|quốc hội|chính phủ|bộ khoa học/gi},
  {id:'safety',  re:/\b(safety|security|deepfakes?|scams?|fraud|hack\w*|misinformation|disinformation|jailbreak\w*|privacy|risks?|vulnerabilit\w*)\b|lừa đảo|giả mạo|an ninh mạng|bảo mật|rủi ro|quyền riêng tư|tin giả|tấn công mạng/gi},
  {id:'model',   re:/\b(launch\w*|releas\w*|unveil\w*|introduc\w*|debut\w*|rolls? out|rolling out|new models?|open[- ]?source|open[- ]weights?|GPT[-‑]?\d[\w.]*|o\d\b|Gemini \d[\w.]*|Claude \w+|Llama \d[\w.]*|Qwen\s?\d[\w.]*|DeepSeek[- ]?\w*|Sora|Veo|Grok \d)\b|ra mắt|phát hành|trình làng|công bố mô hình|mô hình mới|phiên bản mới|mã nguồn mở/gi},
  {id:'business',re:/\b(enterprises?|business(es)?|startups?|funding|raises?|raised|valuation|acquisitions?|acquires?|acquired|partnerships?|partners with|deals?|customers?|revenue|IPO|invest\w*|workforce|productivity|adoption|data cent(er|re)s?|chips?)\b|doanh nghiệp|gọi vốn|định giá|thâu tóm|mua lại|hợp tác|đầu tư|ngân hàng|nhà máy|chuyển đổi số|năng suất|trung tâm dữ liệu|chip/gi},
  {id:'life',    re:/\b(consumers?|apps?|phones?|iPhone|Android|health|medical|doctors?|patients?|education|students?|schools?|teachers?|kids|children|users?|shopping|search|music|film|games?)\b|người dùng|điện thoại|ứng dụng|sức khỏe|sức khoẻ|y tế|bệnh viện|bác sĩ|giáo dục|học sinh|sinh viên|đời sống|gia đình|trẻ em|việc làm/gi},
  {id:'research',re:/\b(research\w*|papers?|study|studies|benchmarks?|scientists?|breakthroughs?|discover\w*)\b|nghiên cứu|nhà khoa học|đột phá|khám phá|công trình/gi}
];
// Ưu tiên khi số lần khớp bằng nhau: chính sách > an toàn > model > doanh nghiệp > đời sống > nghiên cứu
function classifyAI_(title,desc){
  const text=(title||'')+' '+(title||'')+' '+(desc||''); // tiêu đề tính gấp đôi
  let best='general',bestN=0;
  AI_CATEGORIES_.forEach(c=>{
    const n=(text.match(c.re)||[]).length;
    if(n>bestN){best=c.id;bestN=n;}
  });
  return best;
}
// ── Nhóm theo HÃNG (ChatGPT, Gemini, Claude, Copilot, DeepSeek…) — tính lúc đọc nên sửa danh sách là áp dụng ngay cho cả tin cũ ──
// Ưu tiên nhận diện theo tiêu đề; tiêu đề không nhắc hãng nào mới xét 200 ký tự đầu của mô tả. 1 tin có thể thuộc nhiều hãng.
const AI_VENDORS_=[
  {id:'openai',   label:'ChatGPT · OpenAI',    re:/OpenAI|ChatGPT|GPT[-‑ ]?\d|(^|[^A-Za-z])(Sora|Codex|Sam Altman)(?![A-Za-z])/},
  {id:'google',   label:'Gemini · Google',     re:/Gemini|Google|DeepMind|Gemma|NotebookLM|(^|[^A-Za-z])(Veo|Imagen|Bard)(?![A-Za-z])/},
  {id:'anthropic',label:'Claude · Anthropic',  re:/Anthropic|(^|[^A-Za-z])Claude(?![A-Za-z])|Dario Amodei/},
  {id:'microsoft',label:'Copilot · Microsoft', re:/Copilot|Microsoft|Azure|Satya Nadella|(^|[^A-Za-z])Bing(?![A-Za-z])/},
  {id:'deepseek', label:'DeepSeek',            re:/DeepSeek/i},
  {id:'meta',     label:'Meta AI · Llama',     re:/(^|[^A-Za-z])(Meta|Llama|Zuckerberg)(?![A-Za-z])/},
  {id:'xai',      label:'Grok · xAI',          re:/(^|[^A-Za-z])(xAI|Grok)(?![A-Za-z])/},
  {id:'apple',    label:'Apple Intelligence',  re:/(^|[^A-Za-z])(Apple|Siri)(?![A-Za-z])/},
  {id:'nvidia',   label:'Nvidia',              re:/Nvidia/i},
  {id:'amazon',   label:'Amazon · AWS',        re:/Amazon|(^|[^A-Za-z])(AWS|Alexa)(?![A-Za-z])/},
  {id:'mistral',  label:'Mistral',             re:/Mistral/},
  {id:'china',    label:'Qwen & AI Trung Quốc',re:/Qwen|Alibaba|Baidu|ByteDance|Doubao|Kimi|Moonshot|Zhipu|MiniMax|Tencent|Huawei|Trung Quốc|China|Chinese/},
  {id:'vn',       label:'AI Việt Nam',         re:/Việt Nam|Vietnam|Viettel|VNPT|Zalo|VinAI|MISA|Vingroup|Bkav|(^|[^A-Za-z])(FPT|CMC)(?![A-Za-z])/}
];
function vendorsOf_(title,desc){
  const pick=t=>AI_VENDORS_.filter(v=>v.re.test(t)).map(v=>v.id);
  let v=pick(title||'');
  if(!v.length)v=pick((desc||'').substring(0,200));
  return v;
}
const AI_BIG_ENTITY_RE=/OpenAI|Anthropic|Google|DeepMind|Gemini|Meta|Microsoft|Nvidia|NVIDIA|Apple|xAI|DeepSeek|Alibaba|Mistral|Amazon|AWS|Samsung|Viettel|FPT|VNPT/;
function radarTokens_(title){
  const stop={the:1,and:1,for:1,with:1,from:1,that:1,this:1,into:1,over:1,after:1,about:1,will:1,says:1,said:1,new:1,its:1,are:1,has:1,have:1,how:1,why:1,what:1,
    cua:1,cho:1,voi:1,cac:1,nhung:1,duoc:1,khong:1,trong:1,mot:1,nay:1,tai:1,theo:1,den:1,nhu:1,khi:1,the:1,va:1,la:1};
  // "GPT-6"/"Claude 5" → "gpt6"/"claude5"; cắt mỗi từ còn 5 ký tự đầu để "introduces"/"introducing" coi là một
  return stripDiacritics((title||'').toLowerCase()).replace(/([a-z])[-‑ ](\d)/g,'$1$2').replace(/[^a-z0-9\s]/g,' ').split(/\s+/)
    .filter(w=>w.length>=3&&!stop[w]).map(w=>w.substring(0,5));
}
function titleSimilar_(ta,tb){
  if(!ta.length||!tb.length)return false;
  const sb={};tb.forEach(w=>sb[w]=1);
  let inter=0;const sa={};ta.forEach(w=>{if(!sa[w]){sa[w]=1;if(sb[w])inter++;}});
  const union=Object.keys(sa).length+Object.keys(sb).length-inter;
  return (inter>=3&&inter/union>=0.3)||(inter>=2&&Math.min(ta.length,tb.length)<=3&&inter/union>=0.4);
}
function baseRadarScore_(r){
  let s=20;
  if(r.official)s+=15;
  if(AI_BIG_ENTITY_RE.test(r.title))s+=10;
  if(r.category==='model'||r.category==='policy')s+=10;
  else if(r.category==='business'||r.category==='safety')s+=5;
  return s;
}
// Google News: tiêu đề dạng "Tiêu đề - Tên báo" → tách tên báo ra làm nguồn hiển thị
// Trang tổng hợp/SEO hay lọt vào Google News tiếng Anh — bỏ qua (thêm tên vào đây nếu gặp trang rác khác)
const AI_RADAR_PUBLISHER_BLOCK_=/^(Wisevoter|Traders Union|Digg|CASRAI|aksfellowship\.com|The Daily Scrum News|FourWeekMBA|Business Upturn|Newsbytes\.PH|tin\.skydoor\.net|Vietnam\.vn|Thuonghieucongluan\.com\.vn|Benzinga|Yahoo Finance|MSN|Analytics Insight|TipRanks|Seeking Alpha|Investing\.com|AInvest|Blockchain News|Coinpedia|CoinGape)$/i;
function isLowQualityPublisher_(name){return AI_RADAR_PUBLISHER_BLOCK_.test((name||'').trim());}
function splitGnewsTitle_(title){
  const m=(title||'').match(/^(.*\S)\s+-\s+([^-]{2,60})$/);
  return m?{title:m[1],publisher:m[2].trim()}:{title:title,publisher:''};
}

function readAIRadarRows_(sh){
  const raw=sh.getDataRange().getValues();
  return raw.slice(1).filter(r=>(r[0]+'').trim()!=='').map(r=>{
    const a=[];for(let i=0;i<AI_RADAR_HEADERS.length;i++)a.push(r[i]==null?'':r[i]);
    a[7]=toIsoDate_(a[7])||toIsoDate_(a[8])||new Date().toISOString();
    a[8]=toIsoDate_(a[8])||a[7];
    a[10]=(a[10]===true||a[10]==='TRUE'||a[10]==='true')?'TRUE':'';
    for(let i=0;i<a.length;i++)if(typeof a[i]!=='string')a[i]=a[i]+'';
    return a;
  });
}
function writeAIRadarRows_(sh,rows){
  const n=AI_RADAR_HEADERS.length,last=sh.getLastRow();
  if(rows.length)sh.getRange(2,8,rows.length,2).setNumberFormat('@');
  const data=[AI_RADAR_HEADERS].concat(rows);
  sh.getRange(1,1,data.length,n).setValues(data);
  if(last>data.length)sh.getRange(data.length+1,1,last-data.length,n).clearContent();
  try{CacheService.getScriptCache().remove('radar_meta_v1');}catch(e){}
}

// Quét radar. extraRows: các bài MỚI vừa lấy từ feed chính (định dạng ARTICLE_HEADERS) — bài nào nói về AI cũng được đưa vào radar.
// budgetMs: thời gian tối đa được phép dùng.
function scanAIRadar_(extraRows,budgetMs){
  const start=Date.now();
  budgetMs=budgetMs||90000;
  setupAIRadarSheets_();
  const sh=safeGetSheet(SHEET_AI_RADAR);
  const rows=readAIRadarRows_(sh);
  const links=new Set(rows.map(r=>r[2]));
  const titleKeys=new Set(rows.map(r=>radarTokens_(r[1]).join(' ')));
  const minTs=Date.now()-AI_RADAR_MAX_AGE_DAYS_ON_SCAN*86400000;
  const nowIso=new Date().toISOString();
  const added=[];
  function consider(item){
    const title=(item.title||'').trim();
    if(!title||!item.link)return;
    if(links.has(item.link))return;
    const tk=radarTokens_(title).join(' ');
    if(tk&&titleKeys.has(tk))return;
    const pub=toIsoDate_(item.pubDate)||nowIso;
    if(new Date(pub).getTime()<minTs)return;
    const category=classifyAI_(title,item.description);
    const row=[Utilities.getUuid(),title,item.link,(item.description||'').substring(0,300),item.source,category,'',pub,nowIso,item.imageUrl||'','', '1',item.lang||''];
    row[6]=String(baseRadarScore_({title,category,official:item.official}));
    links.add(item.link);if(tk)titleKeys.add(tk);
    added.push(row);
  }
  // 1) Tin AI trong feed chính
  (extraRows||[]).forEach(r=>{
    const text=(r[1]||'')+' '+(r[3]||'');
    if(isAITopic_(text))consider({title:r[1],link:r[2],description:r[3],source:r[4],pubDate:r[7],imageUrl:r[9],lang:/[ăâđêôơư]/i.test(r[1])?'vi':'en'});
  });
  // 2) Nguồn riêng của radar — tải song song theo lô
  addExtraRadarSourcesV2_();
  const sources=getAIRadarSources_();
  const health=_loadSourceHealthMap();
  for(let b=0;b<sources.length;b+=8){
    if(Date.now()-start>budgetMs)break;
    const batch=sources.slice(b,b+8);
    const results=fetchRSSBatch_(batch.map(s=>s.url));
    batch.forEach((src,j)=>{
      const res=results[j];
      const hName='📡 '+src.name;
      if(res.error){setSourceHealth_(health,hName,false,res.error,0);return;}
      let items=res.items.slice().sort((x,y)=>(new Date(y.pubDate).getTime()||0)-(new Date(x.pubDate).getTime()||0));
      let count=0;
      items.forEach(it=>{
        if(count>=src.max)return;
        let title=it.title,source=src.name;
        let desc=it.description;
        if(src.mode==='gnews'){
          const sp=splitGnewsTitle_(it.title);title=sp.title;if(sp.publisher)source=sp.publisher;
          if(isLowQualityPublisher_(source)||/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(title))return; // trang kém chất lượng, tin tiếng Hàn/Nhật/Trung
          desc=''; // mô tả của Google News chỉ là lặp lại tiêu đề + tên báo
          if(!isAITopic_(title))return; // truy vấn Google News đôi khi trả về bài không nói về AI
        }
        if(src.mode==='filter'&&!isAITopic_(title+' '+(it.description||'')))return;
        const before=added.length;
        consider({title,link:it.link,description:desc,source,pubDate:it.pubDate,imageUrl:it.imageUrl,official:src.mode==='official',lang:src.lang});
        if(added.length>before)count++;
      });
      setSourceHealth_(health,hName,true,'',count);
    });
  }
  _saveSourceHealthMap(health);
  // 3) Tính lại điểm "độ phủ" (bao nhiêu nguồn khác cùng đưa tin) cho các tin trong 72 giờ gần đây
  const all=rows.concat(added);
  const recentCut=Date.now()-72*3600000;
  const recent=all.filter(r=>new Date(r[7]).getTime()>=recentCut);
  const toks=recent.map(r=>radarTokens_(r[1]));
  recent.forEach((r,i)=>{
    const srcs={};srcs[r[4]]=1;
    recent.forEach((o,j)=>{if(i!==j&&o[4]!==r[4]&&titleSimilar_(toks[i],toks[j]))srcs[o[4]]=1;});
    const cov=Object.keys(srcs).length;
    const official=getAIRadarSources_Official_(r[4]);
    const base=baseRadarScore_({title:r[1],category:r[5],official});
    r[11]=String(cov);
    r[6]=String(Math.min(100,base+Math.min(36,(cov-1)*12)));
  });
  // Ghi: tin mới lên đầu, còn lại giữ nguyên thứ tự theo ngày đăng (không xoá gì cả)
  all.sort((a,b)=>new Date(b[7])-new Date(a[7]));
  writeAIRadarRows_(sh,all);
  SpreadsheetApp.flush();
  PropertiesService.getScriptProperties().setProperty('radarLastScan',nowIso);
  return{ok:true,added:added.length,total:all.length,lastScan:nowIso};
}
let _officialRadarNames=null;
function getAIRadarSources_Official_(name){
  if(!_officialRadarNames){
    _officialRadarNames={};
    try{getAIRadarSources_().forEach(s=>{if(s.mode==='official')_officialRadarNames[s.name]=1;});}catch(e){}
  }
  return !!_officialRadarNames[name];
}

// Gọi từ app: "Quét ngay"
// Trigger hằng giờ riêng cho AI Radar (tự tạo ở lượt lấy tin đầu tiên sau khi deploy).
// Ngoài các nguồn riêng, đưa vào radar các bài nói về AI mà feed chính vừa lấy trong 3 giờ gần đây.
function scanAIRadarScheduled(e){
  // Gọi từ trigger hoặc editor thì được; gọi từ trình duyệt thì cần quyền như các hàm ghi khác
  if(!(e&&e.triggerUid)&&!checkPin_(null))return{ok:false,pinRequired:true};
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(60000)){Logger.log('⏭️ AI Radar: đang có tiến trình khác, để lượt sau');return{ok:false};}
  try{
    const cut=Date.now()-3*3600000;
    const recent=loadArticleRows().filter(a=>Date.parse(a.fetchDate||a.pubDate)>=cut)
      .map(a=>[a.id,a.title,a.link,a.description,a.source,a.topic,a.topicLabel,a.pubDate,a.fetchDate,a.imageUrl]);
    const rr=scanAIRadar_(recent,240000);
    Logger.log('📡 AI Radar: +'+rr.added+' tin | tổng '+rr.total);
    return rr;
  }catch(err){logError('scanAIRadarScheduled',err.message);throw err;}
  finally{lock.releaseLock();}
}
function ensureRadarTrigger_(){
  try{
    const props=PropertiesService.getScriptProperties();
    if(props.getProperty('radarTriggerV1')==='1')return;
    if(!ScriptApp.getProjectTriggers().some(t=>t.getHandlerFunction()==='scanAIRadarScheduled'))
      ScriptApp.newTrigger('scanAIRadarScheduled').timeBased().everyHours(1).create();
    props.setProperty('radarTriggerV1','1');
    Logger.log('✅ Đã tạo trigger AI Radar (mỗi giờ)');
  }catch(e){logError('ensureRadarTrigger_',e.message);}
}
function scanAIRadarNow_(){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(20000))return{ok:false,error:'Hệ thống đang cập nhật tin, thử lại sau ít phút'};
  try{return scanAIRadar_([],150000);}
  catch(e){logError('scanAIRadarNow',e.message);return{ok:false,error:e.message};}
  finally{lock.releaseLock();}
}

function radarVendorList_(){return AI_VENDORS_.map(v=>({id:v.id,label:v.label}));}
// Đọc radar cho app. opts: {vendor:'all'|'other'|<id hãng>, category:'all'|'hot'|'pinned'|<id>, days:0|1|3|7|30, search:'', page:1}
function getAIRadar(opts){
  try{
    opts=opts||{};
    const sh=safeGetSheet(SHEET_AI_RADAR);
    if(!sh)return{ok:true,items:[],total:0,counts:{},vcounts:{},vendors:radarVendorList_(),lastScan:'',page:1,pageSize:30,hotThreshold:AI_RADAR_HOT_SCORE};
    const rows=readAIRadarRows_(sh);
    const days=parseInt(opts.days)||0;
    const cut=days?Date.now()-days*86400000:-Infinity;
    let items=rows.map(r=>({id:r[0],title:r[1],link:r[2],description:r[3],source:r[4],category:r[5],score:parseInt(r[6])||0,
      pubDate:r[7],fetchDate:r[8],imageUrl:r[9],pinned:r[10]==='TRUE',coverage:parseInt(r[11])||1,lang:r[12],vendors:vendorsOf_(r[1],r[3])}));
    const normT=t=>removeDiacritics((t||'').toLowerCase()).replace(/[^a-z0-9]+/g,' ').trim();
    items.forEach(a=>{const d=normT(a.description),t=normT(a.title);if(d&&t&&(d.indexOf(t)===0||t.indexOf(d)===0))a.description='';});
    items=items.filter(a=>!isLowQualityPublisher_(a.source));
    items=items.filter(a=>a.pinned||new Date(a.pubDate).getTime()>=cut);
    const q=removeDiacritics((opts.search||'').toLowerCase().trim());
    if(q)items=items.filter(a=>removeDiacritics((a.title+' '+a.description+' '+a.source).toLowerCase()).indexOf(q)>=0);
    // Lọc theo hãng trước, rồi mới đếm theo chủ đề (để số trên chip chủ đề khớp với hãng đang chọn)
    const vcounts={all:items.length,other:0};
    items.forEach(a=>{if(!a.vendors.length)vcounts.other++;a.vendors.forEach(v=>vcounts[v]=(vcounts[v]||0)+1);});
    const vend=opts.vendor||'all';
    if(vend==='other')items=items.filter(a=>!a.vendors.length);
    else if(vend!=='all')items=items.filter(a=>a.vendors.indexOf(vend)>=0);
    const counts={all:items.length,hot:0,pinned:0};
    items.forEach(a=>{counts[a.category]=(counts[a.category]||0)+1;if(a.score>=AI_RADAR_HOT_SCORE)counts.hot++;if(a.pinned)counts.pinned++;});
    const cat=opts.category||'all';
    if(cat==='hot')items=items.filter(a=>a.score>=AI_RADAR_HOT_SCORE);
    else if(cat==='pinned')items=items.filter(a=>a.pinned);
    else if(cat!=='all')items=items.filter(a=>a.category===cat);
    if(cat==='hot'){
      // Nổi bật: điểm cao + còn mới (mỗi 24 giờ trừ 8 điểm khi xếp hạng)
      const now=Date.now();
      items.sort((a,b)=>(b.score-(now-new Date(b.pubDate))/10800000)-(a.score-(now-new Date(a.pubDate))/10800000));
    }else items.sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
    const SIZE=opts.all?100000:30,p=Math.max(1,parseInt(opts.page)||1);
    return{ok:true,items:items.slice((p-1)*SIZE,p*SIZE),total:items.length,counts,vcounts,vendors:radarVendorList_(),page:p,pageSize:SIZE,
      lastScan:PropertiesService.getScriptProperties().getProperty('radarLastScan')||'',hotThreshold:AI_RADAR_HOT_SCORE};
  }catch(e){logError('getAIRadar',e.message);return{ok:false,error:e.message,items:[]};}
}

// ── Xoá / ghim — CHỈ chạy khi người dùng bấm trong app ──
function togglePinAIRadar_(id,pinned){
  const sh=safeGetSheet(SHEET_AI_RADAR);if(!sh)return{ok:false,error:'Chưa có sheet AIRadar'};
  const ids=sh.getRange(2,1,Math.max(1,sh.getLastRow()-1),1).getValues();
  for(let i=0;i<ids.length;i++){
    if(ids[i][0]+''===id+''){sh.getRange(i+2,11).setValue(pinned?'TRUE':'');return{ok:true};}
  }
  return{ok:false,error:'Không tìm thấy tin'};
}
function deleteAIRadarItems_(ids){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(20000))return{ok:false,error:'Hệ thống đang cập nhật, thử lại sau ít phút'};
  try{
    const sh=safeGetSheet(SHEET_AI_RADAR);if(!sh)return{ok:false,error:'Chưa có sheet AIRadar'};
    const set=new Set((ids||[]).map(x=>x+''));
    const rows=readAIRadarRows_(sh);
    const kept=rows.filter(r=>!set.has(r[0]));
    writeAIRadarRows_(sh,kept);
    return{ok:true,deleted:rows.length-kept.length,total:kept.length};
  }finally{lock.releaseLock();}
}
// Xoá thủ công các tin cũ hơn N ngày — tin đã ghim luôn được giữ
function deleteAIRadarOlderThan_(days){
  days=parseInt(days)||0;
  if(days<1)return{ok:false,error:'Số ngày không hợp lệ'};
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(20000))return{ok:false,error:'Hệ thống đang cập nhật, thử lại sau ít phút'};
  try{
    const sh=safeGetSheet(SHEET_AI_RADAR);if(!sh)return{ok:false,error:'Chưa có sheet AIRadar'};
    const cut=Date.now()-days*86400000;
    const rows=readAIRadarRows_(sh);
    const kept=rows.filter(r=>r[10]==='TRUE'||new Date(r[7]).getTime()>=cut);
    writeAIRadarRows_(sh,kept);
    return{ok:true,deleted:rows.length-kept.length,total:kept.length};
  }finally{lock.releaseLock();}
}

// ── Bản tin AI hôm nay do Gemini viết (cần Gemini API key) — lưu theo ngày, không tốn lượt nếu đã có ──
function getAIRadarBrief_(force){
  try{
    const props=PropertiesService.getScriptProperties();
    const key='radarBrief_'+todayVN_();
    const cache=CacheService.getScriptCache();
    if(!force){const c=cache.get(key)||props.getProperty(key);if(c)return JSON.parse(c);}
    const cfg=getAppSettings_raw();
    if(!cfg.geminiApiKey)return{ok:false,needKey:true,error:'Cần Gemini API Key (Cài đặt → AI) để tạo bản tin tóm tắt'};
    const res=getAIRadar({category:'all',days:2,all:true});
    const top=(res.items||[]).slice().sort((a,b)=>b.score-a.score).slice(0,18);
    if(top.length<3)return{ok:false,error:'Chưa đủ tin AI trong 48 giờ qua để tóm tắt'};
    const catName={model:'Model & ra mắt',policy:'Chính sách & luật',business:'Doanh nghiệp',life:'Đời sống',safety:'An toàn & rủi ro',research:'Nghiên cứu',general:'Tin AI'};
    const vLabel={};AI_VENDORS_.forEach(v=>vLabel[v.id]=v.label);
    const list=top.map((a,i)=>(i+1)+'. ['+(catName[a.category]||a.category)+(a.vendors.length?' | Hãng: '+a.vendors.map(v=>vLabel[v]).join(', '):'')+'] '+a.title+' — '+a.source+(a.coverage>1?' ('+a.coverage+' nguồn đưa tin)':'')+(a.description?'\n   '+a.description.substring(0,220):'')).join('\n');
    const prompt='Bạn là biên tập viên bản tin công nghệ AI cho người đọc Việt Nam (chủ doanh nghiệp và người đi làm).\n'+
      'Dựa trên danh sách tin dưới đây, viết "Bản tin AI hôm nay" bằng tiếng Việt, ngắn gọn, dễ đọc trên điện thoại:\n'+
      '- Mở đầu 1-2 câu nêu điều đáng chú ý nhất.\n'+
      '- Chia theo HÃNG trước (chỉ hãng nào có tin), mỗi hãng 1 dòng tiêu đề riêng, ví dụ: ChatGPT · OpenAI, Gemini · Google, Claude · Anthropic, Copilot · Microsoft, DeepSeek, Meta AI · Llama, Grok · xAI, Qwen & AI Trung Quốc, AI Việt Nam.\n'+
      '- Tin không gắn với hãng cụ thể xếp vào các nhóm cuối: ⚖️ Chính sách & luật, 🏢 Doanh nghiệp & đời sống, 🔐 An toàn & rủi ro.\n'+
      '- Mỗi tin 1 gạch đầu dòng "•": nói tin gì + 1 câu "→ Ý nghĩa:" với doanh nghiệp/người dùng Việt Nam.\n'+
      '- Gộp các tin trùng nội dung. Không bịa thêm chi tiết ngoài danh sách. Tối đa khoảng 350 từ. Không dùng markdown (không dùng ** hay #).\n\nDanh sách tin:\n'+list;
    let model=(cfg.geminiModel||'').trim()||GEMINI_DEFAULT_MODEL;
    if(/^gemini-(1\.|pro)/i.test(model))model=GEMINI_DEFAULT_MODEL;
    const maxDay=parseInt(cfg.geminiDailyLimit)||50;
    const usedKey='geminiUsed_'+todayVN_();
    const used=parseInt(props.getProperty(usedKey)||'0');
    if(used>=maxDay)return{ok:false,error:'Đã đạt giới hạn '+maxDay+' lần gọi AI/ngày'};
    const genCfg={maxOutputTokens:1500,temperature:0.3};
    if(/2\.5/.test(model))genCfg.thinkingConfig={thinkingBudget:0};
    const resp=UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',
      {method:'post',muteHttpExceptions:true,contentType:'application/json',headers:{'x-goog-api-key':cfg.geminiApiKey},
       payload:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:genCfg})});
    if(resp.getResponseCode()!==200){
      let msg='API lỗi '+resp.getResponseCode();
      try{msg=JSON.parse(resp.getContentText())?.error?.message||msg;}catch(e){}
      logError('getAIRadarBrief',msg);return{ok:false,error:msg};
    }
    const out=JSON.parse(resp.getContentText());
    const text=(out?.candidates?.[0]?.content?.parts||[]).map(p=>p.text||'').join('').trim();
    if(!text)return{ok:false,error:'AI không trả về kết quả'};
    props.setProperty(usedKey,String(used+1));
    const result={ok:true,text:text,createdAt:new Date().toISOString(),count:top.length,sources:top.map(a=>({title:a.title,link:a.link,source:a.source}))};
    try{Object.keys(props.getProperties()).forEach(k=>{if(k.indexOf('radarBrief_')===0&&k!==key)props.deleteProperty(k);});}catch(e){}
    try{cache.put(key,JSON.stringify(result),21600);}catch(e){}
    try{props.setProperty(key,JSON.stringify(result));}catch(e){} // Properties giới hạn ~9KB/giá trị: quá thì chỉ còn bản cache 6 giờ
    return result;
  }catch(e){logError('getAIRadarBrief',e.message);return{ok:false,error:e.message};}
}

// ============================================================
// 🔐 CÁC HÀM PUBLIC CẦN PIN (khi đã đặt Script Property APP_PIN) — thân hàm thật nằm ở bản có "_" ở cuối tên
// ============================================================
function saveAppSetting(){return guarded_(saveAppSetting_,arguments);}
function updateMaxArticlesLimit(){return guarded_(updateMaxArticlesLimit_,arguments);}
function translateWithDeepL(){return guarded_(translateWithDeepL_,arguments);}
function summarizeWithGemini(){return guarded_(summarizeWithGemini_,arguments);}
function addSourceNoisePattern(){return guarded_(addSourceNoisePattern_,arguments);}
function updateSourceNoisePattern(){return guarded_(updateSourceNoisePattern_,arguments);}
function deleteSourceNoiseByDomain(){return guarded_(deleteSourceNoiseByDomain_,arguments);}
function deleteSourceNoisePattern(){return guarded_(deleteSourceNoisePattern_,arguments);}
function addSource(){return guarded_(addSource_,arguments);}
function toggleSource(){return guarded_(toggleSource_,arguments);}
function deleteSource(){return guarded_(deleteSource_,arguments);}
function updateSourcePriority(){return guarded_(updateSourcePriority_,arguments);}
function updateSource(){return guarded_(updateSource_,arguments);}
function saveHighlightToServer(){return guarded_(saveHighlightToServer_,arguments);}
function deleteHighlightFromServer(){return guarded_(deleteHighlightFromServer_,arguments);}
function getHighlightsFromServer(){return guarded_(getHighlightsFromServer_,arguments);}
function exportQuoteNotebook(){return guarded_(exportQuoteNotebook_,arguments);}
function addSpamKeyword(){return guarded_(addSpamKeyword_,arguments);}
function removeSpamKeyword(){return guarded_(removeSpamKeyword_,arguments);}
function updateSpamKeyword(){return guarded_(updateSpamKeyword_,arguments);}
function markArticleSpam(){return guarded_(markArticleSpam_,arguments);}
function deleteSingleArticle(){return guarded_(deleteSingleArticle_,arguments);}
function deleteArticlesOlderThan(){return guarded_(deleteArticlesOlderThan_,arguments);}
function clearErrorLogs(){return guarded_(clearErrorLogs_,arguments);}
function getErrorLogs(){return guarded_(getErrorLogs_,arguments);}
function setupAutoTrigger(){return guarded_(setupAutoTrigger_,arguments);}
function setupSheets(){return guarded_(setupSheets_,arguments);}
function cleanupInvalidArticles(){return guarded_(cleanupInvalidArticles_,arguments);}
function prefetchArticles(){return guarded_(prefetchArticles_,arguments);}
// 📡 AI Radar — quét, ghim, xoá THỦ CÔNG, bản tin Gemini (đọc danh sách bằng getAIRadar không cần PIN)
function scanAIRadarNow(){return guarded_(scanAIRadarNow_,arguments);}
function togglePinAIRadar(){return guarded_(togglePinAIRadar_,arguments);}
function deleteAIRadarItems(){return guarded_(deleteAIRadarItems_,arguments);}
function deleteAIRadarOlderThan(){return guarded_(deleteAIRadarOlderThan_,arguments);}
function getAIRadarBrief(){return guarded_(getAIRadarBrief_,arguments);}
