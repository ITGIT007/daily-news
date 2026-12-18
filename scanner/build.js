// Dựng thư mục web tĩnh để đưa lên GitHub Pages: giao diện (Index.html gốc + lớp chạy trong trình duyệt) + dữ liệu.
//   node scanner/build.js <thư-mục-dữ-liệu> <thư-mục-xuất>
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DATA = path.resolve(process.argv[2] || 'data');
const OUT = path.resolve(process.argv[3] || '_site');
const BUILD = Date.now().toString(36);

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const app = f => path.join(ROOT, 'app', f);
const put = (f, s) => fs.writeFileSync(path.join(OUT, f), s);
const stamp = s => s.replace(/__BUILD__/g, BUILD);

let html = fs.readFileSync(app('Index.html'), 'utf8');
const head = [
  '<link rel="manifest" href="manifest.webmanifest">',
  '<link rel="icon" href="icons/icon.svg" type="image/svg+xml">',
  '<link rel="apple-touch-icon" href="icons/icon-180.png">',
  '<meta name="theme-color" content="#E8380D">',
  '<script src="runtime.js?v=' + BUILD + '"></script>'
].join('\n');
html = html.replace('<link rel="manifest" id="manifestLink">', head);
// Bản GitHub đã có manifest thật → tắt manifest dựng tạm bằng JS của bản Apps Script
html = html.replace('function injectManifest(){', 'function injectManifest(){return;');
if (!html.includes('runtime.js')) throw new Error('Không chèn được runtime.js vào Index.html');
put('index.html', html);
put('404.html', html);

['runtime.js', 'gas-worker.js', 'gas-shim.js'].forEach(f => put(f, stamp(fs.readFileSync(app(f), 'utf8'))));
put('code.js', fs.readFileSync(app('Code.gs'), 'utf8'));
put('sw.js', stamp(fs.readFileSync(app('sw.js'), 'utf8')));
fs.copyFileSync(app('manifest.webmanifest'), path.join(OUT, 'manifest.webmanifest'));
fs.cpSync(app('icons'), path.join(OUT, 'icons'), { recursive: true });
put('.nojekyll', '');

// Dữ liệu (cả trạng thái của bộ quét — lượt sau đọc lại từ đây)
fs.cpSync(DATA, path.join(OUT, 'data'), { recursive: true, filter: s => !/[\\/]\.git([\\/]|$)/.test(s) });
console.log('✅ Đã dựng ' + OUT + ' (build ' + BUILD + ')');
