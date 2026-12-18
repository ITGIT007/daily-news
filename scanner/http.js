// Tải HTTP cho bộ quét. Bộ quét tự xưng tên thật (không giả làm Googlebot); trang bài viết vẫn dùng UA trình duyệt
// di động như bản Apps Script cũ để nhận đúng giao diện mobile mà bộ tách nội dung đã được tinh chỉnh theo.
const BOT_UA = 'Mozilla/5.0 (compatible; DailyNewsReader/2.0; +https://github.com/ITGIT007/daily-news)';

function pickCharset(ct) {
  const m = /charset=([^;]+)/i.exec(ct || '');
  return m ? m[1].trim().replace(/["']/g, '') : 'utf-8';
}

async function fetchOne(q) {
  const headers = Object.assign({}, q.headers || {});
  const ua = headers['User-Agent'] || headers['user-agent'] || '';
  if (!ua || /googlebot/i.test(ua)) { delete headers['user-agent']; headers['User-Agent'] = BOT_UA; }
  if (q.contentType && !headers['Content-Type']) headers['Content-Type'] = q.contentType;
  const init = { method: q.method || 'GET', headers, redirect: q.followRedirects === false ? 'manual' : 'follow', signal: AbortSignal.timeout(q.timeoutMs || 25000) };
  if (q.payload != null && init.method !== 'GET') init.body = typeof q.payload === 'string' ? q.payload : new URLSearchParams(q.payload).toString();
  try {
    const res = await fetch(q.url, init);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    let text;
    try { text = new TextDecoder(pickCharset(ct)).decode(buf); } catch (e) { text = buf.toString('utf8'); }
    const h = {}; res.headers.forEach((v, k) => (h[k] = v));
    return { code: res.status, text, headers: h, finalUrl: res.url };
  } catch (e) {
    return { code: 0, text: '', headers: {}, error: String(e && e.message || e) };
  }
}

async function fetchMany(reqs, conc) {
  const out = new Array(reqs.length);
  let next = 0;
  async function worker() { while (next < reqs.length) { const i = next++; out[i] = await fetchOne(reqs[i]); } }
  await Promise.all(Array.from({ length: Math.min(conc || 8, reqs.length) }, worker));
  return out;
}

module.exports = { fetchOne, fetchMany, BOT_UA };
