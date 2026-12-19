# savant-forensics

Whole-repository incident forensics with **SubQ Savant** (4M context) and **SubQ Snap** (decision gate).
No RAG, no chunking, no vector database: every source file, the recent `git log -p`, and the runtime logs
go into **one** request.

```
packer.ts ──► SubQ Savant ──► SubQ Snap ──► forensics-report.md
 (XML 1–3.5M)   (root cause)    (severity +     forensics-verdict.json
                                BLOCK/ALLOW)
```

## How we used SubQ Savant

- **One request per investigation.** `src/packer.ts` walks the whole repository (skipping `.git`,
  `node_modules`, lockfiles and binaries), extracts `git log -p -n <commits>`, reads every runtime log,
  and serialises all of it into a single numbered-line XML document. Nothing is retrieved, ranked or cut
  for relevance.
- **Savant does the cross-correlation**, which is the actual task: match a log symptom to the code path
  that emits it, match that path to a recent commit, and find the *other* files that depend on the
  changed behaviour. Every claim is required to carry a `[path:line]` citation.
- **Measured, not claimed:** on a 783-file corpus Savant received **1,843,389 prompt tokens in one
  request** (~46% of the 4M window) and returned in 255s with the buried cross-file bug found
  (`src/billing/invoice.js` changed to cents, `src/reporting/ledger.js` still assumes dollars).
- **Snap is the release gate.** Each Savant finding is sent to the Snap Decisions API
  (`POST /v1/systemone`) as typed questions: a `choice` over CRITICAL/HIGH/MEDIUM/LOW and a `noul`
  (yes/no probability) for "should this block deployment?". The JSON verdict is what CI would consume.

## Why this needs 4M context (and why RAG fails here)

A real incident rarely lives in one file. In the bundled demo, a commit changed `expiresAt` from
milliseconds to seconds in `src/auth/session.js`; the middleware still reads milliseconds, while the
sweeper reads seconds. The result is a 401 storm in the logs, but the cause is spread across three files,
one commit, and two log lines that never name each other.

- **Chunking cuts exactly the evidence that matters.** The evidence is a *relationship* between files:
  one value is produced in file A, compared in file B, logged in file C. A 500-line chunk keeps one side.
- **Embeddings rank similarity, not relevance.** `nowMs() > expiresAt` and `expiresAt: nowMs() + ttl` are
  not semantically similar, so top-k retrieval misses the very pair that must be compared. A log line
  saying `401 session expired` is not close to a commit changing a time unit either.
- **Top-k has no guarantee.** You cannot know whether the chunk holding the cause was retrieved. With a
  4M window there is no retrieval step left to be wrong.
- **Global structure is lost.** Retrieved fragments have no call graph, no diff, no ordering. Exact
  `[file:line]` citations are lost too, because chunks were cut.
- **Cross-correlation is an operation over the whole data set.** Log × commit × code only works when all
  three sources sit in one context.

## Benchmark

Measured on a synthetic stress corpus (`npm run stress:generate -- --target-tokens 1500000`), one request
to `subq-savant-1.4`:

| metric | value |
| --- | --- |
| files / lines | 783 / 93,637 |
| git commits / log lines | 10 / 2,507 |
| API prompt tokens | **1,843,389** (~46% of 4M) |
| packer estimate (before calibration) | 1,449,380 (+27.2% under the API count) |
| packer estimate (after calibration) | 1,811,725 (-1.7%) |
| Savant latency | 255s |
| Savant output | 12,710 tokens, 2 findings |
| Snap verdict | BLOCK_DEPLOY, 1 HIGH + 1 MEDIUM |

The planted bug: `src/billing/invoice.js` was changed to return cents, while `src/reporting/ledger.js`
still subtracts it from a dollar amount. The log only shows `computed=129900.00 stored=1299.00`.

## Quickstart

Requires Node.js >= 22.18 (TypeScript runs directly, no build step).

```bash
npm install
export SUBQ_API_KEY=sk-...

# investigate a real repo with its logs
npm start -- --repo /path/to/repo --logs /path/to/logs --commits 50

# pack only: print file/line/token stats, call no model
npm run pack -- --repo /path/to/repo --logs /path/to/logs
```

| Flag | Meaning |
| --- | --- |
| `--repo <path>` | Repository to investigate (required) |
| `--logs <path>` | Log file or directory (optional) |
| `--commits <n>` | Recent commits to include (default 30) |
| `--out <dir>` | Where to write reports (default: current directory) |
| `--max-tokens <n>` | Context budget before trimming logs (default 3,800,000) |
| `--pack-only` | Pack and print stats, call no models |

Environment: `SUBQ_API_KEY` (required), `SUBQ_BASE_URL` (default `https://api.subq.ai/v1`),
`SUBQ_SAVANT_MODEL` (default `subq-savant-1.4`), `SUBQ_SNAP_MODEL` (default `subq-snap-latest`).

## Demo

```bash
npm run demo:generate   # builds demo/repo (4 commits) + demo/logs
npm run demo:run        # full investigation, writes reports into demo/
```

## Outputs

- `forensics-report.md` — verdict, context stats, each finding with severity, Snap decision, root cause,
  `[file:line]` evidence, proposed patch, and the Savant narrative.
- `forensics-verdict.json` — the same data machine-readable, ready for a CI gate.

## Architecture

| File | Role |
| --- | --- |
| `src/packer.ts` | Repo scan, `git log -p`, log ingestion, numbered-line XML, token estimate, log trimming at the budget |
| `src/subq.ts` | OpenAI-compatible client for Savant (chat completions), Snap via the Decisions API, answer → verdict mapping |
| `src/index.ts` | CLI, terminal progress, verdict aggregation, report writers |
| `src/demo.ts` | Generates the demo incident |
| `src/stress.ts` | Generates a large synthetic corpus with a buried cross-file incident |

Token counts are estimated at ~3.2 characters per token, calibrated against the 1.84M-token request
(`chars/4` was 27% low). Savant's window is 4M; the default budget of 3.8M leaves room for the task prompt
and the output.

---

# savant-forensics (Tiếng Việt)

CLI điều tra sự cố trên toàn bộ repository bằng SubQ Savant (4M context) và SubQ Snap (phân loại quyết định).
Không RAG, không chunking, không vector database: mọi file code, toàn bộ `git log -p` gần nhất và toàn bộ
runtime log được đóng gói vào một request duy nhất.

## Vì sao bài toán này cần 4M context

Sự cố thật hiếm khi nằm trong một file. Ví dụ trong bộ demo: một commit "fix" đổi đơn vị `expiresAt` từ
mili-giây sang giây trong `src/auth/session.js`, middleware đọc theo mili-giây nên phiên hết hạn sau 3ms,
còn sweeper đọc theo giây nên thấy phiên vẫn hợp lệ. Hậu quả là bão 401 trong log, nhưng nguyên nhân nằm rải
ở ba file, một commit và hai dòng log không hề nhắc tên nhau.

- **Chunking cắt đúng chỗ quan trọng.** Bằng chứng là một *quan hệ* giữa các file: giá trị sinh ra ở file A,
  so sánh ở file B, ghi log ở file C. Chunk 500 dòng cắt mất một phía.
- **Embedding xếp hạng theo "giống nhau", không theo "liên quan".** `nowMs() > expiresAt` và
  `expiresAt: nowMs() + ttl` không giống nhau về ngữ nghĩa, nên top-k bỏ sót đúng cặp cần đối chiếu.
- **Top-k không có bảo đảm.** Không biết chunk chứa nguyên nhân đã được lấy hay chưa. Với 4M thì không còn
  bước "lấy" nào để sai.
- **Mất toàn cục và mất số dòng**, nên trích dẫn `[file:line]` chính xác cũng mất.

## Cài đặt và chạy

Yêu cầu Node.js >= 22.18 (chạy TypeScript trực tiếp, không cần build).

```bash
npm install
npm test
export SUBQ_API_KEY=sk-...
npm start -- --repo /path/to/repo --logs /path/to/logs --commits 50
npm run pack -- --repo /path/to/repo --logs /path/to/logs   # chỉ đóng gói, không gọi model
npm run demo:generate                                       # tạo demo/repo + demo/logs
npm run demo:run                                            # điều tra đầy đủ
npm run stress:generate -- --target-tokens 1500000           # corpus lớn để stress context
```

Tham số, biến môi trường và đầu ra giống phần tiếng Anh ở trên. Ước lượng token dùng ~3.2 ký tự/token,
đã hiệu chỉnh từ lần chạy thật 1.84M token.
