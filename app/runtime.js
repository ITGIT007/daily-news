/* Thay thế google.script.run của Apps Script: chuyển lời gọi sang Web Worker chạy Code.gs ngay trong trình duyệt.
 * Phải nạp TRƯỚC mã giao diện (Index.html gốc). */
(function () {
  'use strict';
  var OV_KEY = 'dn_overlay_v1';
  var worker = null, ready = null, seq = 0, pending = {};

  function loadOverlay() { try { return JSON.parse(localStorage.getItem(OV_KEY) || 'null') || { sheets: {}, props: { set: {}, del: [] } }; } catch (e) { return { sheets: {}, props: { set: {}, del: [] } }; } }
  function saveOverlay(o) {
    try { localStorage.setItem(OV_KEY, JSON.stringify(o)); }
    catch (e) { console.warn('Không lưu được dữ liệu riêng trên máy', e); }
  }

  function getVersion() {
    // meta.json đổi sau mỗi lượt quét → dùng làm khoá phiên bản để trình duyệt lấy dữ liệu mới
    return fetch('data/meta.json?t=' + Date.now(), { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (m) { window.__DN_META = m; return m.updatedAt || String(Date.now()); })
      .catch(function () { return String(Math.floor(Date.now() / 600000)); });
  }

  function start() {
    worker = new Worker('gas-worker.js?v=__BUILD__');
    ready = new Promise(function (resolve) {
      worker.onmessage = function (ev) {
        var m = ev.data || {};
        if (m.type === 'ready') { if (m.error) console.error('Khởi động lỗi:', m.error); resolve(); return; }
        if (m.type === 'result') {
          var p = pending[m.id]; delete pending[m.id];
          if (m.overlay) saveOverlay(m.overlay);
          if (!p) return;
          if (m.error) { var e = new Error(m.error.message); e.name = m.error.name; p.fail(e, p.user); }
          else p.ok(m.result, p.user);
        }
      };
      worker.onerror = function (e) { console.error('Worker lỗi', e); };
      getVersion().then(function (v) { worker.postMessage({ type: 'init', version: v, overlay: loadOverlay() }); });
    });
  }

  function invoke(fn, args, ok, fail, user) {
    if (!worker) start();
    // Hàm DOM/Date… không truyền qua worker được → chuẩn hoá như Apps Script (JSON)
    var clean;
    try { clean = JSON.parse(JSON.stringify(args, function (k, v) { return v === undefined ? null : v; })); } catch (e) { clean = args; }
    ready.then(function () {
      var id = ++seq;
      pending[id] = { ok: ok || function () {}, fail: fail || function (e) { console.error(fn, e); }, user: user };
      worker.postMessage({ type: 'call', id: id, fn: fn, args: clean });
    });
  }

  function makeRunner(ok, fail, user) {
    var base = {
      withSuccessHandler: function (f) { return makeRunner(f, fail, user); },
      withFailureHandler: function (f) { return makeRunner(ok, f, user); },
      withUserObject: function (u) { return makeRunner(ok, fail, u); }
    };
    return new Proxy(base, {
      get: function (t, name) {
        if (name in t) return t[name];
        if (typeof name !== 'string' || name === 'then') return undefined;
        return function () { invoke(name, Array.prototype.slice.call(arguments), ok, fail, user); };
      }
    });
  }

  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = makeRunner(null, null, undefined);
  window.google.script.host = { close: function () {}, setHeight: function () {}, setWidth: function () {}, editor: { focus: function () {} }, origin: location.origin };
  window.google.script.url = { getLocation: function (cb) { cb({ hash: location.hash.slice(1), parameter: {}, parameters: {} }); } };
  window.DN = {
    resetLocalData: function () { localStorage.removeItem(OV_KEY); location.reload(); },
    overlaySize: function () { return (localStorage.getItem(OV_KEY) || '').length; }
  };
  start();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }
})();
