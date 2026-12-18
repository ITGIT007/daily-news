# Daily News — đọc tin tức + AI Radar

Ứng dụng đọc tin (bản chuyển từ Google Apps Script sang GitHub). Mở trên điện thoại:
**https://itgit007.github.io/daily-news/** → Chia sẻ → *Thêm vào MH chính* để dùng như app.

## Kiến trúc

```
GitHub Actions (mỗi 30 phút)                     GitHub Pages (điện thoại mở)
┌──────────────────────────────┐                ┌────────────────────────────────┐
│ scanner/run.js               │  nhánh gh-pages│ index.html  (giao diện cũ)     │
│  └ chạy app/Code.gs gốc      │ ─────────────▶ │ runtime.js  (thay google.script│
│     · lấy RSS 21 nguồn       │   JSON         │              .run)             │
│     · AI Radar 24 nguồn      │                │ gas-worker.js: chạy Code.gs    │
│     · lọc trùng, dọn bài cũ  │                │   ngay trong trình duyệt, đọc  │
│  └ tải sẵn toàn văn bài mới  │                │   data/*.json                  │
└──────────────────────────────┘                └────────────────────────────────┘
```

- `app/Code.gs`: mã máy chủ gốc (gần như nguyên vẹn). `app/gas-shim.js` giả lập SpreadsheetApp, UrlFetchApp,
  XmlService, CacheService, PropertiesService… để Code.gs chạy được cả trong Node lẫn trình duyệt.
- `app/Index.html`: giao diện gốc. Lúc dựng trang, `scanner/build.js` chèn `runtime.js` và manifest PWA vào.
- `seed/sheets/*.json`: dữ liệu chuyển từ Google Sheet ngày 19/12/2026. Chỉ dùng ở lượt quét đầu tiên.

## Dữ liệu nằm ở đâu

| Dữ liệu | Vị trí |
|---|---|
| Bài viết (giữ 2.000 bài mới nhất) | nhánh `gh-pages` → `data/` `sheets/Articles.json` |
| Tin AI Radar (không tự xoá) | nhánh `gh-pages` → `data/` `sheets/AIRadar.json` |
| Nguồn tin, nguồn AI Radar | nhánh `gh-pages` → `data/` `sheets/Config.json`, `sheets/AIRadarSources.json` |
| Từ khoá spam, cài đặt mặc định | nhánh `gh-pages` → `data/` `sheets/SpamKeywords.json`, `sheets/AppSettings.json` |
| Toàn văn bài đã tải sẵn | nhánh `gh-pages` → `data/` `content/<mã>.json` |
| Tình trạng nguồn, nhật ký lỗi, bản tin AI | nhánh `gh-pages` → `data/` `props.json` |
| Thao tác riêng của bạn: đã lưu, đọc sau, xoá, ghim, cài đặt, khoá Gemini | trình duyệt trên từng máy (localStorage + IndexedDB) |

Nhánh `gh-pages` (trang web + dữ liệu) được ghi đè mỗi lượt quét: chỉ còn 1 commit, nên repo không phình to.

## Sửa nguồn tin

Sửa `sheets/Config.json` (tin tức) hoặc `sheets/AIRadarSources.json` (AI Radar) trong thư mục `data/` của nhánh `gh-pages` ngay trên GitHub.
Mỗi dòng: `[tên, url RSS, topic, nhãn, bật(true/false), ưu tiên]`. Lượt quét kế tiếp sẽ dùng cấu hình mới.
Bật/tắt nguồn trong app chỉ có tác dụng hiển thị trên máy đó.

## Quét ngay / bản tin AI

- Quét ngay: tab **Actions** → **Quét tin** → **Run workflow**.
- Bản tin AI tóm tắt hằng ngày: thêm secret `GEMINI_API_KEY` (Settings → Secrets and variables → Actions).
  Tóm tắt từng bài trong app: nhập Gemini API Key trong Cài đặt của app (khoá chỉ lưu trên máy bạn).

## Giới hạn so với bản Apps Script

- Đã lưu / Đọc sau / cài đặt không tự đồng bộ giữa các máy.
- DeepL không cho dịch trực tiếp từ trình duyệt. Hãy dùng Gemini.
- Xuất sổ trích dẫn ra Google Docs không còn.
- Vài trang chặn tải tự động (VD: The Guardian RSS, Ars Technica toàn văn). Với các trang này, bấm "Mở bài gốc".
- GitHub tạm dừng lịch chạy tự động nếu repo không có hoạt động trong 60 ngày. Khi đó, vào Actions và bật lại.
