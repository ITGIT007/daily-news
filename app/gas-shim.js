/* Lớp giả lập các dịch vụ Google Apps Script để Code.gs chạy được NGOÀI Google:
 *  - trong GitHub Actions (Node) — bộ quét tin định kỳ
 *  - trong Web Worker của trình duyệt — "máy chủ" ngay trên điện thoại
 * Dữ liệu sheet = mảng 2 chiều (dòng 1 là tiêu đề) lấy từ các file JSON.
 *
 * io = {
 *   loadSheet(name) -> mảng 2 chiều hoặc null        (đồng bộ)
 *   fetchSync(requests) -> [{code, text, headers}]  (đồng bộ)
 *   props: object chứa Script Properties
 *   log(msg)
 * }
 */
(function (root) {
  'use strict';

  // ── băm URL thành tên file nội dung bài (giống hệt ở Node và trình duyệt) ──
  function urlKey(url) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    const s = String(url || '');
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  // ── MD5 (cho Utilities.computeDigest) ──
  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    return Array.from(unescape(encodeURIComponent(str))).map(c => c.charCodeAt(0));
  }
  function md5Bytes(bytes) {
    const K = [], S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    const len = bytes.length, msg = bytes.slice();
    msg.push(0x80);
    while (msg.length % 64 !== 56) msg.push(0);
    const bitLen = len * 8;
    for (let i = 0; i < 8; i++) msg.push(i < 4 ? (bitLen >>> (8 * i)) & 0xff : (Math.floor(bitLen / 4294967296) >>> (8 * (i - 4))) & 0xff);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let o = 0; o < msg.length; o += 64) {
      const M = [];
      for (let i = 0; i < 16; i++) M[i] = msg[o + i * 4] | (msg[o + i * 4 + 1] << 8) | (msg[o + i * 4 + 2] << 16) | (msg[o + i * 4 + 3] << 24);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        const tmp = D; D = C; C = B;
        const x = (A + F + K[i] + M[g]) | 0, sh = S[(i >> 4) * 4 + (i % 4)];
        B = (B + ((x << sh) | (x >>> (32 - sh)))) | 0; A = tmp;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const out = [];
    [a0, b0, c0, d0].forEach(v => { for (let i = 0; i < 4; i++) { const b = (v >>> (8 * i)) & 0xff; out.push(b > 127 ? b - 256 : b); } });
    return out; // byte có dấu như Java/GAS
  }
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i] & 255, b = i + 1 < bytes.length ? bytes[i + 1] & 255 : NaN, c = i + 2 < bytes.length ? bytes[i + 2] & 255 : NaN;
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (isNaN(b) ? '=' : B64[(n >> 6) & 63]) + (isNaN(c) ? '=' : B64[n & 63]);
    }
    return s;
  }
  const toBytes = v => (typeof v === 'string' ? utf8Bytes(v) : Array.from(v || []));

  // ── Utilities.formatDate với mẫu kiểu Java ──
  function tzOffsetMin(tz, d) {
    const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(tz || '');
    if (m) return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
    if (/^(GMT|UTC|Z)$/i.test(tz || '')) return 0;
    try {
      const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d);
      const g = t => parseInt(p.find(x => x.type === t).value, 10);
      return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(d.getTime() / 1000) * 1000) / 60000);
    } catch (e) { return 420; }
  }
  function formatDate(date, tz, pattern) {
    const d = new Date(date);
    if (isNaN(d.getTime())) throw new Error('Invalid date');
    const t = new Date(d.getTime() + tzOffsetMin(tz, d) * 60000);
    const pad = (n, l) => String(n).padStart(l, '0');
    const map = {
      yyyy: pad(t.getUTCFullYear(), 4), yy: pad(t.getUTCFullYear() % 100, 2), MM: pad(t.getUTCMonth() + 1, 2), M: String(t.getUTCMonth() + 1),
      dd: pad(t.getUTCDate(), 2), d: String(t.getUTCDate()), HH: pad(t.getUTCHours(), 2), H: String(t.getUTCHours()),
      mm: pad(t.getUTCMinutes(), 2), ss: pad(t.getUTCSeconds(), 2), SSS: pad(t.getUTCMilliseconds(), 3)
    };
    let out = '', i = 0;
    while (i < pattern.length) {
      if (pattern[i] === "'") { const j = pattern.indexOf("'", i + 1); out += pattern.slice(i + 1, j < 0 ? undefined : j); i = j < 0 ? pattern.length : j + 1; continue; }
      const tok = ['yyyy', 'SSS', 'yy', 'MM', 'dd', 'HH', 'mm', 'ss', 'M', 'd', 'H'].find(k => pattern.startsWith(k, i));
      if (tok) { out += map[tok]; i += tok.length; } else { out += pattern[i]; i++; }
    }
    return out;
  }

  // ── Bảng tính trong bộ nhớ ──
  function colToNum(s) { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n; }
  function Sheet(ss, name, values) {
    this._ss = ss; this._name = name; this._v = values || []; this.dirty = false;
  }
  Sheet.prototype = {
    getName() { return this._name; },
    getSheetName() { return this._name; },
    getSheetId() { return 0; },
    _touch() { this.dirty = true; },
    _trim() { const v = this._v; while (v.length && v[v.length - 1].every(c => c === '' || c == null)) v.pop(); },
    getLastRow() { this._trim(); return this._v.length; },
    getLastColumn() { let m = 0; this._v.forEach(r => { for (let i = r.length - 1; i >= 0; i--) if (r[i] !== '' && r[i] != null) { if (i + 1 > m) m = i + 1; break; } }); return m; },
    getMaxRows() { return Math.max(1000, this._v.length); },
    getMaxColumns() { return Math.max(26, this.getLastColumn()); },
    getDataRange() { return new Range(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); },
    getRange(a, b, c, d) {
      if (typeof a === 'string') {
        const m = /^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/i.exec(a.replace(/^.*!/, ''));
        if (!m) throw new Error('Range không hợp lệ: ' + a);
        const c1 = colToNum(m[1]), r1 = m[2] ? +m[2] : 1, c2 = m[3] ? colToNum(m[3]) : c1, r2 = m[4] ? +m[4] : (m[2] && !m[3] ? r1 : Math.max(1, this.getLastRow()));
        return new Range(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
      }
      return new Range(this, a, b, c == null ? 1 : c, d == null ? 1 : d);
    },
    appendRow(row) { this._trim(); this._v.push(row.slice()); this._touch(); return this; },
    deleteRow(i) { this._v.splice(i - 1, 1); this._touch(); return this; },
    deleteRows(i, n) { this._v.splice(i - 1, n); this._touch(); return this; },
    insertRowsAfter(i, n) { const w = this.getLastColumn(); this._v.splice(i, 0, ...Array.from({ length: n }, () => Array(w).fill(''))); this._touch(); return this; },
    insertRowBefore(i) { return this.insertRowsAfter(i - 1, 1); },
    clear() { this._v = []; this._touch(); return this; },
    clearContents() { return this.clear(); },
    sort() { return this; },
    activate() { return this; },
    setFrozenRows() { return this; }, setFrozenColumns() { return this; },
    setColumnWidth() { return this; }, setColumnWidths() { return this; },
    autoResizeColumns() { return this; }, setRowHeight() { return this; },
    hideColumns() { return this; }, setTabColor() { return this; },
    getFilter() { return null; }
  };
  function Range(sh, r, c, nr, nc) { this._s = sh; this._r = r; this._c = c; this._nr = nr; this._nc = nc; }
  const noop = function () { return this; };
  Range.prototype = {
    getValues() {
      const out = [];
      for (let i = 0; i < this._nr; i++) {
        const row = this._s._v[this._r - 1 + i] || [], o = [];
        for (let j = 0; j < this._nc; j++) { const v = row[this._c - 1 + j]; o.push(v == null ? '' : v); }
        out.push(o);
      }
      return out;
    },
    getDisplayValues() { return this.getValues().map(r => r.map(v => (v === true ? 'TRUE' : v === false ? 'FALSE' : String(v)))); },
    getValue() { return this.getValues()[0][0]; },
    _set(i, j, v) {
      const V = this._s._v, R = this._r - 1 + i, C = this._c - 1 + j;
      while (V.length <= R) V.push([]);
      const row = V[R];
      while (row.length < C) row.push('');
      row[C] = v instanceof Date ? v.toISOString() : v;
    },
    setValues(vals) {
      if (vals.length !== this._nr || (vals[0] && vals[0].length !== this._nc)) throw new Error('Số dòng/cột của dữ liệu không khớp với vùng ô');
      vals.forEach((row, i) => row.forEach((v, j) => this._set(i, j, v)));
      this._s._touch(); return this;
    },
    setValue(v) { for (let i = 0; i < this._nr; i++) for (let j = 0; j < this._nc; j++) this._set(i, j, v); this._s._touch(); return this; },
    clearContent() { for (let i = 0; i < this._nr; i++) for (let j = 0; j < this._nc; j++) if (this._s._v[this._r - 1 + i]) this._set(i, j, ''); this._s._trim(); this._s._touch(); return this; },
    clear() { return this.clearContent(); },
    insertCheckboxes() { const v = this.getValues(); v.forEach((row, i) => row.forEach((x, j) => { if (x === '' || x == null) this._set(i, j, false); else if (x === 'TRUE' || x === 'FALSE') this._set(i, j, x === 'TRUE'); })); this._s._touch(); return this; },
    getNumRows() { return this._nr; }, getNumColumns() { return this._nc; },
    getRow() { return this._r; }, getColumn() { return this._c; },
    getLastRow() { return this._r + this._nr - 1; },
    setBackground: noop, setFontColor: noop, setFontWeight: noop, setFontSize: noop, setNumberFormat: noop,
    setHorizontalAlignment: noop, setVerticalAlignment: noop, setWrap: noop, setWrapStrategy: noop, setFontFamily: noop,
    setDataValidation: noop, setBorder: noop, setNote: noop, activate: noop
  };
  function Spreadsheet(io) { this._io = io; this._sheets = {}; }
  Spreadsheet.prototype = {
    getId() { return 'github-data'; },
    getUrl() { return ''; },
    getName() { return 'DailyNews'; },
    getSheetByName(name) {
      if (!(name in this._sheets)) {
        const v = this._io.loadSheet(name);
        this._sheets[name] = v ? new Sheet(this, name, v) : null;
      }
      return this._sheets[name];
    },
    insertSheet(name) { const s = new Sheet(this, name, []); s.dirty = true; this._sheets[name] = s; return s; },
    getSheets() { return Object.values(this._sheets).filter(Boolean); },
    deleteSheet(s) { this._sheets[s.getName()] = null; },
    loadedSheets() { return this._sheets; }
  };

  // ── XmlService (bộ đọc XML gọn, khoan dung lỗi) ──
  const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  function decodeXml(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); try { return String.fromCodePoint(n); } catch (x) { return m; } }
      return XML_ENT[e.toLowerCase()] != null ? XML_ENT[e.toLowerCase()] : m;
    });
  }
  function Ns(prefix, uri) { this._p = prefix || ''; this._u = uri || ''; }
  Ns.prototype = { getURI() { return this._u; }, getPrefix() { return this._p; } };
  function El(name, attrs, parent) {
    this._qn = name; this._attrs = attrs; this._parent = parent; this._kids = []; this._ns = {};
    const i = name.indexOf(':'); this._prefix = i > 0 ? name.slice(0, i) : ''; this._local = i > 0 ? name.slice(i + 1) : name;
  }
  El.prototype = {
    _lookup(prefix) { for (let e = this; e; e = e._parent) if (prefix in e._ns) return e._ns[prefix]; return prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : ''; },
    _uri() { return this._lookup(this._prefix); },
    getName() { return this._local; },
    getQualifiedName() { return this._qn; },
    getNamespace() { return new Ns(this._prefix, this._uri()); },
    _match(name, ns) {
      const els = this._kids.filter(k => k instanceof El && (name == null || k._local === name));
      const uri = ns ? ns.getURI() : '';
      if (name == null && !ns) return els;
      const strict = els.filter(k => k._uri() === uri);
      // GAS so khớp đúng namespace; ở đây nới lỏng: không có phần tử khớp đúng thì lấy theo tên (VD feed RSS 1.0/RDF)
      return strict.length ? strict : els;
    },
    getChildren(name, ns) { return this._match(name, ns); },
    getChild(name, ns) { return this._match(name, ns)[0] || null; },
    getChildText(name, ns) { const c = this.getChild(name, ns); return c ? c.getText() : null; },
    getText() { return this._kids.filter(k => typeof k === 'string').join(''); },
    getValue() { return this._kids.map(k => (typeof k === 'string' ? k : k.getValue())).join(''); },
    getAttribute(name, ns) {
      for (const k in this._attrs) {
        const i = k.indexOf(':'), local = i > 0 ? k.slice(i + 1) : k, pre = i > 0 ? k.slice(0, i) : '';
        if (local !== name || pre === 'xmlns' || k === 'xmlns') continue;
        if (ns && this._lookup(pre) !== ns.getURI() && pre) continue;
        if (!ns && pre) continue;
        const v = this._attrs[k]; return { getValue: () => v, getName: () => local };
      }
      return null;
    },
    getAttributes() { return Object.keys(this._attrs).map(k => ({ getName: () => k, getValue: () => this._attrs[k] })); },
    getParentElement() { return this._parent; }
  };
  function parseXml(text) {
    const docRoot = new El('#doc', {}, null);
    let cur = docRoot, i = 0;
    const s = String(text).replace(/^\uFEFF/, '');
    const n = s.length;
    while (i < n) {
      const lt = s.indexOf('<', i);
      if (lt < 0) { const t = s.slice(i); if (cur !== docRoot && t) cur._kids.push(decodeXml(t)); break; }
      if (lt > i && cur !== docRoot) cur._kids.push(decodeXml(s.slice(i, lt)));
      if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (s.startsWith('<![CDATA[', lt)) { const e = s.indexOf(']]>', lt + 9); cur._kids.push(s.slice(lt + 9, e < 0 ? n : e)); i = e < 0 ? n : e + 3; continue; }
      if (s.startsWith('<?', lt)) { const e = s.indexOf('?>', lt + 2); i = e < 0 ? n : e + 2; continue; }
      if (s.startsWith('<!', lt)) {
        let depth = 0, j = lt + 2;
        for (; j < n; j++) { if (s[j] === '[') depth++; else if (s[j] === ']') depth--; else if (s[j] === '>' && depth <= 0) break; }
        i = j + 1; continue;
      }
      if (s[lt + 1] === '/') {
        const e = s.indexOf('>', lt); const nm = s.slice(lt + 2, e).trim();
        let k = cur; while (k && k !== docRoot && k._qn !== nm) k = k._parent;
        if (k && k !== docRoot) cur = k._parent || docRoot;
        i = e < 0 ? n : e + 1; continue;
      }
      // thẻ mở: tìm '>' ngoài dấu nháy
      let j = lt + 1, q = null;
      for (; j < n; j++) { const ch = s[j]; if (q) { if (ch === q) q = null; } else if (ch === '"' || ch === "'") q = ch; else if (ch === '>') break; }
      let body = s.slice(lt + 1, j); const selfClose = body.endsWith('/'); if (selfClose) body = body.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(body); if (!m) { i = j + 1; continue; }
      const attrs = {}; const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"']+))/g; let a;
      const rest = body.slice(m[1].length);
      while ((a = re.exec(rest))) attrs[a[1]] = decodeXml(a[3] != null ? a[3] : a[4] != null ? a[4] : a[5]);
      const el = new El(m[1], attrs, cur === docRoot ? null : cur);
      for (const k in attrs) { if (k === 'xmlns') el._ns[''] = attrs[k]; else if (k.startsWith('xmlns:')) el._ns[k.slice(6)] = attrs[k]; }
      if (cur === docRoot) { if (!docRoot._root) docRoot._root = el; else { i = j + 1; continue; } } else cur._kids.push(el);
      if (!selfClose) cur = el;
      i = j + 1;
    }
    if (!docRoot._root) throw new Error('Nội dung không phải XML hợp lệ');
    return { getRootElement: () => docRoot._root };
  }

  // ── Tạo bộ dịch vụ GAS ──
  function createGasServices(io) {
    const log = io.log || function () {};
    const ss = new Spreadsheet(io);
    const props = io.props;
    const cacheStore = new Map();
    const cache = {
      get(k) { const e = cacheStore.get(k); if (!e) return null; if (e.exp < Date.now()) { cacheStore.delete(k); return null; } return e.v; },
      put(k, v, ttl) { cacheStore.set(k, { v: String(v), exp: Date.now() + (ttl || 600) * 1000 }); },
      putAll(o, ttl) { Object.keys(o).forEach(k => cache.put(k, o[k], ttl)); },
      getAll(keys) { const o = {}; keys.forEach(k => { const v = cache.get(k); if (v != null) o[k] = v; }); return o; },
      remove(k) { cacheStore.delete(k); },
      removeAll(keys) { keys.forEach(k => cacheStore.delete(k)); }
    };
    const propsSvc = {
      getProperty(k) { return Object.prototype.hasOwnProperty.call(props, k) ? String(props[k]) : null; },
      setProperty(k, v) { props[k] = String(v); if (io.onProps) io.onProps(); return propsSvc; },
      deleteProperty(k) { delete props[k]; if (io.onProps) io.onProps(); return propsSvc; },
      getProperties() { return Object.assign({}, props); },
      setProperties(o, del) { if (del) Object.keys(props).forEach(k => delete props[k]); Object.keys(o).forEach(k => props[k] = String(o[k])); if (io.onProps) io.onProps(); return propsSvc; },
      deleteAllProperties() { Object.keys(props).forEach(k => delete props[k]); if (io.onProps) io.onProps(); return propsSvc; },
      getKeys() { return Object.keys(props); }
    };
    const lock = { tryLock() { return true; }, waitLock() {}, releaseLock() {}, hasLock() { return true; } };
    function mkResp(r) {
      return {
        getResponseCode: () => r.code,
        getContentText: () => r.text || '',
        getHeaders: () => r.headers || {},
        getAllHeaders: () => r.headers || {},
        getBlob: () => ({ getDataAsString: () => r.text || '', getContentType: () => (r.headers || {})['content-type'] || '' }),
        getContent: () => utf8Bytes(r.text || '')
      };
    }
    function normReq(u, o) {
      if (typeof u === 'object' && u) { o = u; u = u.url; }
      o = o || {};
      return { url: u, method: (o.method || 'get').toUpperCase(), headers: o.headers || {}, payload: o.payload, contentType: o.contentType, followRedirects: o.followRedirects !== false, mute: !!o.muteHttpExceptions };
    }
    function check(r, q) {
      if (!q.mute && (r.code === 0 || r.code >= 400)) throw new Error(r.code === 0 ? ('Không kết nối được: ' + q.url + (r.error ? ' (' + r.error + ')' : '')) : ('Request failed for ' + q.url + ' returned code ' + r.code));
      return mkResp(r);
    }
    const UrlFetchApp = {
      fetch(u, o) { const q = normReq(u, o); return check(io.fetchSync([q])[0], q); },
      fetchAll(list) { const qs = list.map(x => normReq(x)); return io.fetchSync(qs).map((r, i) => check(r, qs[i])); }
    };
    const trig = { timeBased: () => trig, everyHours: () => trig, everyMinutes: () => trig, everyDays: () => trig, atHour: () => trig, create: () => ({ getHandlerFunction: () => '' }) };
    const unsupported = what => { throw new Error(what + ' không có trên bản GitHub'); };
    return {
      SpreadsheetApp: { openById: () => ss, getActiveSpreadsheet: () => ss, flush() {}, newDataValidation: () => ({ requireCheckbox() { return this; }, build() { return {}; } }) },
      CacheService: { getScriptCache: () => cache, getUserCache: () => cache, getDocumentCache: () => cache },
      PropertiesService: { getScriptProperties: () => propsSvc, getUserProperties: () => propsSvc, getDocumentProperties: () => propsSvc },
      LockService: { getScriptLock: () => lock, getUserLock: () => lock, getDocumentLock: () => lock },
      UrlFetchApp,
      XmlService: { parse: parseXml, getNamespace: (a, b) => (b == null ? new Ns('', a) : new Ns(a, b)), getNoNamespace: () => new Ns('', '') },
      Utilities: {
        getUuid: () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); })),
        formatDate,
        sleep(ms) { if (io.sleep) io.sleep(ms); },
        computeDigest(alg, v) { return md5Bytes(toBytes(v)); },
        base64Encode: v => b64(toBytes(v)),
        base64EncodeWebSafe: v => b64(toBytes(v)).replace(/\+/g, '-').replace(/\//g, '_'),
        DigestAlgorithm: { MD5: 'MD5', SHA_1: 'SHA_1', SHA_256: 'SHA_256' },
        Charset: { UTF_8: 'UTF-8', US_ASCII: 'US-ASCII' }
      },
      Logger: { log: m => { log(m); } },
      Session: { getActiveUser: () => ({ getEmail: () => 'owner' }), getEffectiveUser: () => ({ getEmail: () => 'owner' }), getScriptTimeZone: () => 'Asia/Ho_Chi_Minh' },
      ScriptApp: { getProjectTriggers: () => [], newTrigger: () => trig, deleteTrigger() {}, getService: () => ({ getUrl: () => '' }) },
      HtmlService: { createHtmlOutputFromFile: () => unsupported('HtmlService'), XFrameOptionsMode: { ALLOWALL: 'ALLOWALL' } },
      ContentService: { createTextOutput: () => unsupported('ContentService'), MimeType: {} },
      DocumentApp: { create: () => unsupported('Xuất sổ trích dẫn ra Google Docs'), ParagraphHeading: {} },
      DriveApp: { getFileById: () => unsupported('Google Drive'), Access: {}, Permission: {} },
      _spreadsheet: ss
    };
  }

  // ── So sánh 2 bản sheet theo khoá cột A (dùng cho lớp dữ liệu riêng của từng máy) ──
  function diffSheet(base, cur) {
    const key = r => (r && r[0] != null ? String(r[0]) : '');
    const bm = new Map(); (base || []).forEach((r, i) => { if (i && key(r)) bm.set(key(r), JSON.stringify(r)); });
    const seen = new Set(), up = {}, order = [];
    let changed = false;
    (cur || []).forEach((r, i) => {
      if (!i || !key(r)) return;
      const k = key(r); seen.add(k);
      const j = JSON.stringify(r);
      if (bm.get(k) !== j) { up[k] = r; order.push(k); changed = true; }
    });
    const del = [];
    bm.forEach((v, k) => { if (!seen.has(k)) { del.push(k); changed = true; } });
    const hdr = JSON.stringify((cur || [])[0] || []) !== JSON.stringify((base || [])[0] || []) ? (cur || [])[0] : null;
    if (hdr) changed = true;
    return changed ? { up, order, del, hdr } : null;
  }
  function applyDiff(base, d, opts) {
    const rows = (base || []).map(r => r.slice());
    if (!d) return rows;
    if (!rows.length) rows.push(d.hdr || []);
    if (d.hdr) rows[0] = d.hdr;
    const del = new Set(d.del || []);
    const idx = new Map();
    let out = [rows[0]];
    rows.slice(1).forEach(r => { const k = r[0] != null ? String(r[0]) : ''; if (k && del.has(k)) return; idx.set(k, out.length); out.push(r); });
    (d.order || Object.keys(d.up || {})).forEach(k => {
      const r = d.up[k]; if (!r) return;
      if (idx.has(k)) out[idx.get(k)] = r;
      else if (!(opts && opts.dropMissing)) { idx.set(k, out.length); out.push(r); }
    });
    return out;
  }

  const api = { createGasServices, urlKey, parseXml, formatDate, diffSheet, applyDiff, md5Bytes };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GasShim = api;
})(typeof self !== 'undefined' ? self : this);
