# Demo recording guide (OBS)

Mục tiêu: một video 45–60 giây, một take, chứng minh tool nhồi cả repo vào **một** request và tìm ra bug liên file.

## Chuẩn bị trước khi quay

Chạy trước để dữ liệu có sẵn (không chạy trong lúc quay, vì lần đầu mất vài chục giây):

```bash
npm install
npm run demo:generate
npm run stress:generate -- --target-tokens 1500000
npm run pack -- --repo stress/repo --logs stress/logs   # warm-up, xem output trước
```

Chuẩn bị 3 cửa sổ terminal (hoặc 1 cửa sổ, chạy lần lượt):
1. thư mục `savant-forensics`
2. `stress/forensics-report.md` mở sẵn ở phần Verdict + Finding 1
3. `stress/forensics-verdict.json`

Terminal: theme tối, font 18–20pt, cửa sổ ~120×35, xoá màn hình trước khi quay.

## OBS

- **Sources** → `+` → **Window Capture** → chọn cửa sổ terminal.
- **Settings → Video**: base 1920×1080, output 1920×1080, 30 FPS.
- **Settings → Output**: Recording → MP4, encoder phần cứng (NVENC/QSV) hoặc x264.
- **Audio**: tắt mic nếu không thuyết minh (Mixer → mute Microphone).
- Quay bằng **Start Recording**, không stream.

## Storyboard (một take)

| Thời lượng | Màn hình | Hành động |
| --- | --- | --- |
| 0–5s | terminal | `npm run pack -- --repo stress/repo --logs stress/logs --commits 10` |
| 5–8s | terminal | dừng lại cho thấy `files 783 · lines 93,637` và thanh `36.2% of 4M` |
| 8–20s | report | mở `stress/forensics-report.md`, cuộn chậm qua Verdict và Finding 1: vị trí `src/reporting/ledger.js:5`, các dòng evidence `invoice.js:5`, `ledger.js:6`, dòng log `computed=129900.00 stored=1299.00` |
| 20–28s | terminal | `cat stress/forensics-verdict.json` (thấy `"decision": "BLOCK_DEPLOY"`) |
| 28–35s | terminal | `npm test` (4 pass) |

Không quay lúc `demo:run` đang gọi Savant: mất 3–4 phút. Nếu muốn có cảnh gọi model thật, quay riêng phần
`[255.4s] Savant returned 2 findings (1,843,389 in / 12,710 out)` trong `stress/savant-run.log` rồi ghép.

## Post text gợi ý

> Pointed @subquadratic Savant at a 783-file repo with git history and runtime logs in ONE request
> (1.84M tokens, no RAG). It traced a 401 storm across 3 files and a commit. Snap then gated the
> release: BLOCK_DEPLOY.
> Repo: github.com/txqt/savant-forensics
> #BuiltWithSavant #contest

## Sau khi quay

- Video < 2:20, ưu tiên GIF/MP4 nhỏ để X upload nhanh.
- Đăng X kèm repo link, tag `@subquadratic`, `#BuiltWithSavant #contest`.
- Điền entry form với link post và repo trước deadline 11:59pm PT.
