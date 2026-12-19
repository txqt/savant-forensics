import { execFileSync } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export interface PackOptions {
  repo: string;
  logs?: string;
  commits?: number;
  maxTokens?: number;
}

export interface PackResult {
  xml: string;
  tokens: number;
  files: number;
  lines: number;
  logFiles: number;
  logLines: number;
  gitCommits: number;
  logsTruncated: boolean;
  warnings: string[];
}

/** SubQ Savant's context window. */
export const CONTEXT_WINDOW_TOKENS = 4_000_000;
/** Above this we trim logs so the request stays inside the window. */
export const DEFAULT_MAX_TOKENS = 3_800_000;

/**
 * Rough token estimate: ~3.2 characters per token.
 * Calibrated against a 1.84M-token Savant request: chars/4 underestimated by 27%.
 */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.2);

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt",
  ".cache", ".turbo", "vendor", "target", "__pycache__", ".venv", "venv",
  ".idea", ".vscode", ".gradle", ".terraform",
]);

const SKIP_FILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
  "bun.lockb", "Cargo.lock", "poetry.lock", "Pipfile.lock", "composer.lock",
  "Gemfile.lock", "go.sum", ".DS_Store",
]);

const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tiff", ".svgz",
  ".pdf", ".zip", ".gz", ".tgz", ".7z", ".rar", ".jar", ".war", ".exe", ".dll",
  ".so", ".dylib", ".bin", ".dat", ".mp3", ".mp4", ".mov", ".avi", ".wav", ".woff",
  ".woff2", ".ttf", ".eot", ".otf", ".sqlite", ".db", ".class", ".pyc", ".wasm",
]);

const fmt = (value: number): string => value.toLocaleString("en-US");

export async function pack(options: PackOptions): Promise<PackResult> {
  const repo = path.resolve(options.repo);
  const repoInfo = await stat(repo).catch(() => null);
  if (!repoInfo?.isDirectory()) throw new Error(`--repo is not a directory: ${repo}`);
  const commits = options.commits ?? 30;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const warnings: string[] = [];

  // 1. Every text file in the repository, nothing retrieved, nothing chunked.
  const filePaths = await collectFiles(repo);
  const fileEntries: { rel: string; lines: string[] }[] = [];
  for (const file of filePaths) {
    const text = await readTextFile(file);
    if (text === null) continue;
    fileEntries.push({ rel: toPosix(path.relative(repo, file)), lines: splitLines(text) });
  }
  const totalLines = fileEntries.reduce((sum, file) => sum + file.lines.length, 0);
  const lineNumberWidth = String(totalLines).length;

  const repoParts: string[] = [
    `<repository path="${attr(repo)}" files="${fileEntries.length}" lines="${totalLines}">`,
  ];
  for (const file of fileEntries) {
    repoParts.push(`<file path="${attr(file.rel)}" lines="${file.lines.length}">`);
    repoParts.push(numberLines(file.lines, lineNumberWidth));
    repoParts.push(`</file>`);
  }
  repoParts.push(`</repository>`);
  const repoXml = repoParts.join("\n");

  // 2. Recent history, patches included.
  const git = readGitHistory(repo, commits);
  if (git.error) warnings.push(`git history unavailable: ${git.error}`);
  const gitXml = git.text
    ? `<git_history commits="${git.count}">\n${escapeXml(git.text)}\n</git_history>`
    : `<git_history commits="0">\n[no git history: ${escapeXml(git.error ?? "empty repository")}]\n</git_history>`;

  // 3. Runtime logs, trimmed from the oldest entries when they blow the budget.
  let logEntries: { rel: string; content: string }[] = [];
  if (options.logs) {
    const logsRoot = path.resolve(options.logs);
    for (const file of await collectLogFiles(logsRoot)) {
      const text = await readTextFile(file);
      if (text === null) continue;
      logEntries.push({ rel: toPosix(path.relative(logsRoot, file)) || path.basename(file), content: text });
    }
    if (logEntries.length === 0) warnings.push(`no readable log files under ${options.logs}`);
  }

  const headTokens = estimateTokens(repoXml) + estimateTokens(gitXml);
  const logBudget = Math.max(0, maxTokens - headTokens);
  let logsTruncated = false;
  if (logEntries.length > 0 && estimateTokens(renderLogs(logEntries)) > logBudget) {
    const trimmed = trimLogs(logEntries, logBudget * 4);
    logEntries = trimmed.entries;
    logsTruncated = true;
    warnings.push("runtime logs exceeded the token budget; kept the newest log entries only");
  }
  const logsXml = logEntries.length > 0 ? renderLogs(logEntries) : "";

  const xml = [`<context tool="savant-forensics">`, repoXml, gitXml, logsXml, `</context>`]
    .filter(Boolean)
    .join("\n");
  const tokens = estimateTokens(xml);
  if (tokens > maxTokens) {
    warnings.push(`packed context is still ~${fmt(tokens)} tokens after truncation (budget ${fmt(maxTokens)})`);
  }

  return {
    xml,
    tokens,
    files: fileEntries.length,
    lines: totalLines,
    logFiles: logEntries.length,
    logLines: logEntries.reduce((sum, entry) => sum + splitLines(entry.content).length, 0),
    gitCommits: git.count,
    logsTruncated,
    warnings,
  };
}

async function collectFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  await walk(root, files);
  return files.sort();
}

async function walk(dir: string, files: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(full, files);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      if (BINARY_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      files.push(full);
    }
  }
}

async function collectLogFiles(target: string): Promise<string[]> {
  let info;
  try {
    info = await stat(target);
  } catch {
    throw new Error(`--logs path not found: ${target}`);
  }
  if (info.isFile()) return [target];
  if (!info.isDirectory()) return [];
  const files: string[] = [];
  await walk(target, files);
  const stamped = await Promise.all(
    files.map(async (file) => ({ file, mtime: (await stat(file)).mtimeMs })),
  );
  return stamped.sort((a, b) => a.mtime - b.mtime).map((entry) => entry.file);
}

async function readTextFile(file: string): Promise<string | null> {
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch {
    return null;
  }
  if (buffer.subarray(0, 8192).includes(0)) return null; // binary
  return buffer.toString("utf8");
}

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function numberLines(lines: string[], width: number): string {
  return lines
    .map((line, index) => `${String(index + 1).padStart(width)} | ${escapeXml(line)}`)
    .join("\n");
}

function readGitHistory(repo: string, commits: number): { text: string; count: number; error?: string } {
  try {
    const text = execFileSync(
      "git",
      ["log", "-p", "-n", String(commits), "--no-color", "--no-ext-diff", "--stat"],
      { cwd: repo, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const count = (text.match(/^commit [0-9a-f]{7,40}$/gm) ?? []).length;
    return { text, count };
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr ?? "") : "";
    const firstLine = stderr.split("\n").find((line) => line.trim()) ?? (error instanceof Error ? error.message.split("\n")[0] : String(error));
    return { text: "", count: 0, error: firstLine.trim() };
  }
}

function renderLogs(entries: { rel: string; content: string }[]): string {
  const parts: string[] = ["<runtime_logs>"];
  for (const entry of entries) {
    parts.push(`<log path="${attr(entry.rel)}" lines="${splitLines(entry.content).length}">`);
    parts.push(escapeXml(entry.content.replace(/\s+$/, "")));
    parts.push(`</log>`);
  }
  parts.push("</runtime_logs>");
  return parts.join("\n");
}

/** Keep the newest log content that fits, dropping the oldest lines first. */
function trimLogs(
  entries: { rel: string; content: string }[],
  budgetChars: number,
): { entries: { rel: string; content: string }[]; truncated: boolean } {
  const kept: { rel: string; content: string }[] = [];
  let used = 0;
  let skipped = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const room = budgetChars - used;
    if (entry.content.length <= room) {
      kept.unshift(entry);
      used += entry.content.length;
      continue;
    }
    if (room > 200) {
      const tail = entry.content.slice(entry.content.length - room);
      const firstNewline = tail.indexOf("\n");
      kept.unshift({
        rel: entry.rel,
        content: `...[truncated]\n${firstNewline >= 0 ? tail.slice(firstNewline + 1) : tail}`,
      });
    }
    skipped = index > 0 || room <= 200;
    break;
  }
  return { entries: kept, truncated: skipped || kept.length < entries.length };
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function attr(text: string): string {
  return escapeXml(text).replace(/"/g, "&quot;");
}

function toPosix(file: string): string {
  return file.split(path.sep).join("/");
}
