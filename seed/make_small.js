// Sinh các sheet nhỏ (cấu hình) từ dữ liệu đã xuất khỏi Google Sheet ngày 2026-12-19.
const fs = require('fs');
const D = __dirname + '/sheets/';
const T = '🖥️ Công Nghệ', F = '💰 Tài Chính', G = '🌍 Tổng Hợp';
const cfg = [['Tên nguồn', 'RSS URL', 'Topic ID', 'Topic Label', 'Kích hoạt', 'Độ ưu tiên']].concat([
  ['VnExpress CN', 'https://vnexpress.net/rss/khoa-hoc-cong-nghe.rss', 'congnghe', T],
  ['VnExpress KD', 'https://vnexpress.net/rss/kinh-doanh.rss', 'taichinh', F],
  ['VnExpress', 'https://vnexpress.net/rss/tin-moi-nhat.rss', 'tonghop', G],
  ['Dân Trí', 'https://dantri.com.vn/rss/home.rss', 'tonghop', G],
  ['Tinh Tế', 'https://feeds.feedburner.com/tinhte/', 'congnghe', T],
  ['GenK', 'https://genk.vn/rss/home.rss', 'congnghe', T],
  ['CafeBiz', 'https://cafebiz.vn/rss/home.rss', 'taichinh', F],
  ['Tuổi Trẻ', 'https://tuoitre.vn/rss/tin-moi-nhat.rss', 'tonghop', G],
  ['Thanh Niên', 'https://thanhnien.vn/rss/home.rss', 'tonghop', G],
  ['BBC Tiếng Việt', 'http://www.bbc.co.uk/vietnamese/index.xml', 'tonghop', G],
  ['Cafef', 'https://m.cafef.vn/tai-chinh-quoc-te.rss', 'taichinh', F],
  ['BBCT', 'https://feeds.bbci.co.uk/news/technology/rss.xml', 'congnghe', T],
  ['BBCB', 'https://feeds.bbci.co.uk/news/business/rss.xml', 'taichinh', F],
  ['BBC World', 'https://feeds.bbci.co.uk/news/world/rss.xml', 'tonghop', G],
  ['TechCru', 'https://techcrunch.com/feed/', 'congnghe', T],
  ['Theguardian', 'https://www.theguardian.com/world/rss', 'tonghop', G],
  ['Ars', 'https://feeds.arstechnica.com/arstechnica/index', 'congnghe', T],
  ['Theverge', 'https://www.theverge.com/rss/index.xml', 'congnghe', T],
  ['VnEconomy', 'https://vneconomy.vn/tai-chinh.rss', 'taichinh', F],
  ['Al Jazeera', 'https://www.aljazeera.com/xml/rss/all.xml', 'tonghop', G],
  ['DW', 'https://rss.dw.com/rdf/rss-en-all', 'tonghop', G],
].map(r => r.concat([true, 0])));

const gn = (q, vi) => 'https://news.google.com/rss/search?q=' + q + (vi ? '&hl=vi&gl=VN&ceid=VN:vi' : '&hl=en-US&gl=US&ceid=US:en');
const radar = [['Tên nguồn', 'RSS URL', 'Kiểu (official/ai/filter/gnews)', 'Ngôn ngữ', 'Kích hoạt', 'Số tin tối đa mỗi lượt']].concat([
  ['OpenAI News', 'https://openai.com/news/rss.xml', 'official', 'en', 6],
  ['Google AI Blog', 'https://blog.google/technology/ai/rss/', 'official', 'en', 6],
  ['Google DeepMind', 'https://deepmind.google/blog/rss.xml', 'official', 'en', 6],
  ['Hugging Face', 'https://huggingface.co/blog/feed.xml', 'official', 'en', 5],
  ['NVIDIA Blog', 'https://blogs.nvidia.com/feed/', 'filter', 'en', 5],
  ['TechCrunch AI', 'https://techcrunch.com/category/artificial-intelligence/feed/', 'ai', 'en', 8],
  ['The Verge AI', 'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml', 'ai', 'en', 8],
  ['MIT Tech Review AI', 'https://www.technologyreview.com/topic/artificial-intelligence/feed', 'ai', 'en', 6],
  ['Ars Technica AI', 'https://arstechnica.com/ai/feed/', 'ai', 'en', 6],
  ['Wired AI', 'https://www.wired.com/feed/tag/ai/latest/rss', 'ai', 'en', 6],
  ['Google News · Chính sách AI', gn('(%22AI%20regulation%22%20OR%20%22AI%20Act%22%20OR%20%22AI%20policy%22%20OR%20%22AI%20law%22%20OR%20%22AI%20executive%20order%22)%20when%3A3d'), 'gnews', 'en', 8],
  ['Google News · Model AI mới', gn('(launches%20OR%20releases%20OR%20unveils%20OR%20%22new%20model%22)%20(OpenAI%20OR%20Anthropic%20OR%20Gemini%20OR%20Claude%20OR%20Llama%20OR%20DeepSeek%20OR%20Qwen%20OR%20Mistral%20OR%20Grok)%20when%3A2d'), 'gnews', 'en', 8],
  ['Google News · AI doanh nghiệp', gn('(%22enterprise%20AI%22%20OR%20%22AI%20adoption%22%20OR%20%22AI%20agents%22%20business)%20when%3A2d'), 'gnews', 'en', 6],
  ['Google News · Trí tuệ nhân tạo (VN)', gn('%22tr%C3%AD%20tu%E1%BB%87%20nh%C3%A2n%20t%E1%BA%A1o%22%20when%3A2d', 1), 'gnews', 'vi', 8],
  ['Google News · AI cho doanh nghiệp (VN)', gn('AI%20%22doanh%20nghi%E1%BB%87p%22%20when%3A3d', 1), 'gnews', 'vi', 6],
  ['Google News · Luật & chính sách AI (VN)', gn('(%22lu%E1%BA%ADt%20tr%C3%AD%20tu%E1%BB%87%20nh%C3%A2n%20t%E1%BA%A1o%22%20OR%20%22quy%20%C4%91%E1%BB%8Bnh%20v%E1%BB%81%20AI%22%20OR%20%22ch%C3%ADnh%20s%C3%A1ch%20AI%22%20OR%20%22lu%E1%BA%ADt%20AI%22)%20when%3A7d', 1), 'gnews', 'vi', 6],
  ['GenK AI', 'https://genk.vn/rss/ai.rss', 'ai', 'vi', 6],
  ['VnExpress Số hoá', 'https://vnexpress.net/rss/so-hoa.rss', 'filter', 'vi', 6],
  ['The Decoder', 'https://the-decoder.com/feed/', 'ai', 'en', 6],
  ['Simon Willison', 'https://simonwillison.net/atom/everything/', 'filter', 'en', 4],
  ['Apple Machine Learning', 'https://machinelearning.apple.com/rss.xml', 'official', 'en', 3],
  ['AWS Machine Learning', 'https://aws.amazon.com/blogs/machine-learning/feed/', 'official', 'en', 3],
  ['Meta Engineering', 'https://engineering.fb.com/feed/', 'filter', 'en', 3],
  ['Google News · Anthropic & Claude', gn('(Anthropic%20OR%20%22Claude%20AI%22)%20when%3A2d'), 'gnews', 'en', 6],
].map(r => [r[0], r[1], r[2], r[3], true, r[4]]));

const spam = `vay tiền|lãi suất|đầu tư|kiếm tiền|việc nhẹ|sàn ảo|tiền ảo|hoàn vốn|nợ xấu|tín dụng|đáo hạn|rút tiền|thanh khoản|chữa khỏi|triệt để|bí quyết|thần dược|gia truyền|giảm cân|tăng cân|sinh lý|hết nám|trị mụn|tiêu mỡ|đặc trị|thảo dược|nhận quà|trúng thưởng|click ngay|mã otp|cực sốc|kinh hoàng|ngỡ ngàng|chấn động|cạn lời|hết hồn|bóc phốt|lộ clip|đáp trả|dậy sóng|thực hư|tin nhắn|tiểu tam|giật chồng|điềm báo|vận hạn|tử vi|bùa chú|cải vận|xuyên không|bói toán|lương cao|không lỗ|bao lời|bảo hiểm|lướt sóng|bắt đáy|tài khoản|khóa tài|xác minh|cập nhật|ưu đãi|quà tặng|vận may|đổi đời|phát tài|trúng số|quay số|mở thưởng|vay nóng|tiền nhanh|không thế|thế chấp|hỗ trợ|giải ngân|hồ sơ|chứng minh|thu nhập|thụ động|lợi nhuận|siêu lời|cam kết|hoàn tiền|khuyến mãi|giảm giá|thanh lý|xả hàng|hàng hiệu|giá rẻ|nửa giá|mua ngay|đặt hàng|giao dịch|sàn vàng|ngoại hối|tiền tệ|tỷ giá|chứng khoán|phái sinh|hợp đồng|bán khống|ôm hàng|bơm thổi|thao túng|tin đồn|thất thiệt|giả mạo|mạo danh|lừa đảo|chiếm đoạt|hack nick|bẻ khóa|mã độc|virus lạ|tống tiền|đe dọa|khủng bố|tự vẫn|tự tử|bạo lực|đánh ghen|đâm chém|hỗn chiến|thanh toán|trả thù|bóc mẽ|vạch trần|bại lộ|sờ gáy|khẩu chiến|tranh cãi|ồn ào|lùm xùm|tai tiếng|thị phi|sao xẹt|ca sĩ|diễn viên|hoa hậu|người mẫu|đình đám|nổi tiếng|tai họa|vận xui|hạn nặng|sao xấu|thái tuế|tam tai|kim lâu|hoang ốc|kiếm tiền online|lãi suất khủng|đầu tư 1 vốn 4 lời|thanh khoản ngay|hoàn vốn 100%|tự do tài chính|crypto x100|sàn forex|vay tiền nhanh|không cần thế chấp|nhận tiền ngay|việc nhẹ lương cao|tuyển cộng tác viên online|gõ captcha kiếm tiền|xem video nhận thưởng|đầu tư tài chính thông minh|hoàn tiền không giới hạn|quỹ đầu tư mạo hiểm|siêu lợi nhuận|bao lỗ hoàn tiền|app vay tiền uy tín|hỗ trợ nợ xấu|giải ngân trong ngày|thẻ tín dụng đen|đáo hạn thẻ tín dụng|rút tiền mặt từ thẻ|vay không cần chứng minh thu nhập|hùn vốn kinh doanh siêu lợi nhuận|nhân đôi tài khoản|bot trade tự động|tài chính 4.0|bán tín hiệu forex|lướt sóng crypto|nhận định thị trường chuẩn xác 100%|hệ thống đầu tư tự động|kiếm thu nhập thụ động mỗi ngày|đầu tư tài chính không rủi ro|bảo hiểm vốn 100%|mua bán tiền ảo giá rẻ|sàn giao dịch quốc tế uy tín|chữa dứt điểm|bí quyết gia truyền|thần dược|giảm cân cấp tốc|tăng sinh lý|hết nám vĩnh viễn|cam kết hoàn tiền|đặc trị|khỏi 100%|tiêu biến u|đông y gia truyền|bài thuốc bí truyền|tăng cơ giảm mỡ cấp tốc|trị tận gốc tiểu đường|ổn định huyết áp vĩnh viễn|thanh lọc cơ thể độc tố|mọc tóc sau 7 ngày|trắng da cấp tốc|nâng cơ trẻ hóa không cần dao kéo|bài thuốc xương khớp 3 đời|tiêu mỡ bụng không cần tập|bài thuốc chữa yếu sinh lý|hoàn toàn từ thảo dược tự nhiên|không tác dụng phụ|đặc trị hôi nách vĩnh viễn|khỏi bệnh hoàn toàn không cần phẫu thuật|trị dứt điểm viêm xoang|đặc trị trĩ nội trĩ ngoại|thuốc nam gia truyền 3 đời|phục hồi chức năng gan thận|cắt kính cận thị không cần mổ|tăng chiều cao ở tuổi trưởng thành|trị dứt điểm hói đầu|đặc trị đau nhức xương khớp|kem trị mụn triệt để sau 3 ngày|chúc mừng bạn đã trúng thưởng|nhận ngay quà tặng|click vào đây|xác nhận tài khoản|mã otp|cập nhật thông tin|tài khoản bị khóa|nhận liền tay|trao giải đặc biệt|bấm vào liên kết|kích hoạt tài khoản ngay|xác minh danh tính|hoàn thành biểu mẫu|nhận xe hơi miễn phí|iphone 15 pro max miễn phí|trúng thưởng xe máy|phiếu mua hàng 10 triệu|quà tri ân khách hàng|nhận học bổng toàn phần|cập nhật số điện thoại nhận quà|truy cập đường dẫn sau|xác nhận thông tin trúng thưởng|hoàn tất thủ tục nhận quà|nhận mã code độc quyền|nâng cấp tài khoản vip miễn phí|nhận thưởng ngay bây giờ|tài khoản của bạn sắp bị hủy|bạn đã nhận được phần quà giá trị|vui lòng đăng nhập để nhận thưởng|xác nhận nhận quà ngay|sốc|ngỡ ngàng|không thể tin nổi|cạn lời|chấn động|kinh hoàng|dở khóc dở cười|hết hồn|sửng sốt|chết lặng|ngã ngửa|bí mật động trời|sự thật ngỡ ngàng|không ai ngờ tới|kết cục đắng ngắt|cái kết nghẹn ngào|phơi bày sự thật|lật tẩy chiêu trò|sự thật phũ phàng|giật mình thon thót|khóc rấm rứt|bàng hoàng phát hiện|rợn tóc gáy|tai họa ập đến|thót tim cảnh báo|sự thật phơi bày|cú lừa ngoạn mục|bí mật được hé lộ|chi tiết rợn người|diễn biến mới nhất cực sốc|bóc phốt|đáp trả gắt|lộ clip|thực hư chuyện|dân mạng dậy sóng|khẩu chiến|ngọc nữ|đại gia|mối quan hệ mập mờ|thái độ ngôi sao|sao hạng a|lộ ảnh nóng|nguyên nhân sâu xa|sự thật đằng sau`.split('|');

const settings = [['key', 'value', 'description'],
  ['geminiModel', 'gemini-2.5-flash', 'Model AI sử dụng'],
  ['geminiDailyLimit', '50', 'Giới hạn gọi AI mỗi ngày'],
  ['geminiMaxLength', '200', 'Số từ tối đa khi tóm tắt'],
  ['displayView', 'flat', ''], ['displayTheme', 'warm', ''], ['displayAlign', 'justify', ''],
  ['spamRetentionDays', '5', ''], ['displayFontFamily', 'rounded', ''], ['autoTranslate', '0', ''],
  ['translateMode', 'full', ''], ['xlatColor', 'green', ''], ['displayFontSize', '16', ''],
  ['maxArticlesKeep', '2000', ''], ['autoRead', '1', ''], ['translateEngine', 'deepl', ''], ['autoTopDigest', '1', '']];

const w = (n, v) => fs.writeFileSync(D + n + '.json', JSON.stringify(v));
w('Config', cfg); w('AIRadarSources', radar);
w('SpamKeywords', [['keyword', 'addedAt']].concat(spam.map(k => [k, ''])));
w('SourceNoise', [['domain', 'pattern', 'addedAt']]);
w('AppSettings', settings);
w('Highlights', [['id', 'articleId', 'link', 'title', 'source', 'topicLabel', 'text', 'note', 'createdAt', 'tags']]);
w('SpamOverrides', [['articleId', 'status', 'markedAt'], ['3179f8b7-61e4-45c3-9fa4-21f9dd59feaa', 'notspam', '2026-08-23T06:28:38.917Z']]);

// Kiểu dữ liệu như Sheets trả về: số là number, ô checkbox là boolean
const ra = JSON.parse(fs.readFileSync(D + 'AIRadar.json', 'utf8'));
ra.forEach((r, i) => { if (!i) return; while (r.length < 13) r.push(''); r[6] = r[6] === '' ? '' : Number(r[6]); r[11] = r[11] === '' ? '' : Number(r[11]); r[10] = r[10] === 'TRUE' || r[10] === true; });
w('AIRadar', ra);
const ar = JSON.parse(fs.readFileSync(D + 'Articles.json', 'utf8'));
ar.forEach(r => { while (r.length < 10) r.push(''); });
w('Articles', ar);
console.log('ok', cfg.length, radar.length, spam.length, ra.length, ar.length);
