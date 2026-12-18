// Tiến trình con: nhận danh sách request (JSON qua stdin), tải song song, trả kết quả (JSON qua stdout).
// Dùng để Code.gs (vốn gọi UrlFetchApp ĐỒNG BỘ) chạy được trong Node.
const { fetchMany } = require('./http');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => (input += d));
process.stdin.on('end', async () => {
  const reqs = JSON.parse(input || '[]');
  const out = await fetchMany(reqs, 8);
  process.stdout.write(JSON.stringify(out));
});
