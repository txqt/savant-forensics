#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pack, CONTEXT_WINDOW_TOKENS, DEFAULT_MAX_TOKENS } from "./packer.ts";
import type { PackResult } from "./packer.ts";
import { createSubqClient, runSavant, triageFindings, SAVANT_MODEL, SNAP_MODEL, SEVERITIES } from "./subq.ts";
import type { Decision, Severity, TriagedFinding } from "./subq.ts";

const tty = Boolean(process.stdout.isTTY);
const paint = (code: string, text: string): string => (tty ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (t: string) => paint("1", t);
const dim = (t: string) => paint("2", t);
const cyan = (t: string) => paint("36", t);
const green = (t: string) => paint("32", t);
const yellow = (t: string) => paint("33", t);
const red = (t: string) => paint("31", t);
const magenta = (t: string) => paint("35", t);

const fmt = (value: number): string => value.toLocaleString("en-US");
const startedAt = Date.now();
const elapsed = (): string => dim(`[${((Date.now() - startedAt) / 1000).toFixed(1).padStart(5)}s]`);
const step = (message: string): void => console.log(`${elapsed()} ${cyan("›")} ${message}`);
const ok = (message: string): void => console.log(`${elapsed()} ${green("✓")} ${message}`);
const warn = (message: string): void => console.log(`${elapsed()} ${yellow("!")} ${message}`);

interface CliOptions {
  repo?: string;
  logs?: string;
  commits: number;
  out?: string;
  maxTokens?: number;
  packOnly: boolean;
  help: boolean;
}

interface OverallVerdict {
  decision: Decision;
  severity: Severity;
  counts: Record<Severity, number>;
}

function banner(): void {
  console.log();
  console.log(`  ${bold("SAVANT FORENSICS")} ${dim("· whole-repo incident forensics on SubQ")}`);
  console.log(`  ${dim("─".repeat(52))}`);
  console.log();
}

function usage(): void {
  console.log(`${bold("Usage")}
  savant-forensics --repo <path> [--logs <file|dir>] [--commits <n>] [options]

${bold("Required")}
  --repo <path>        Repository to investigate

${bold("Options")}
  --logs <path>        Runtime log file or directory (optional)
  --commits <n>        Recent commits to include (default 30)
  --out <dir>          Where to write the reports (default: current directory)
  --max-tokens <n>     Context budget before trimming logs (default ${fmt(DEFAULT_MAX_TOKENS)})
  --pack-only          Build the context and print stats, call no models
  -h, --help           Show this help

${bold("Environment")}
  SUBQ_API_KEY         Required unless --pack-only
  SUBQ_BASE_URL        Default https://subq.ai/v1
  SUBQ_SAVANT_MODEL    Default subq-savant-1.4
  SUBQ_SNAP_MODEL      Default subq-snap

${bold("Example")}
  SUBQ_API_KEY=... npm start -- --repo ../my-service --logs ./logs --commits 50
  npm run demo:generate`);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { commits: 30, packOnly: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => {
      const value = argv[++index];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--repo":
        options.repo = next();
        break;
      case "--logs":
        options.logs = next();
        break;
      case "--commits":
        options.commits = parseNumber(next(), "--commits");
        break;
      case "--out":
        options.out = next();
        break;
      case "--max-tokens":
        options.maxTokens = parseNumber(next(), "--max-tokens");
        break;
      case "--pack-only":
        options.packOnly = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

function parseNumber(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${flag} expects a positive number, got "${value}"`);
  return Math.floor(parsed);
}

function printUsage(estimated: number, actual: number): void {
  if (actual <= 0) return;
  const delta = ((actual - estimated) / Math.max(1, estimated)) * 100;
  console.log(
    `   ${dim("context")} estimated ${bold(fmt(estimated))} · API ${bold(fmt(actual))} · ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%`,
  );
}

function meter(tokens: number): void {
  const width = 38;
  const filled = Math.min(width, Math.round((tokens / CONTEXT_WINDOW_TOKENS) * width));
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const percent = ((tokens / CONTEXT_WINDOW_TOKENS) * 100).toFixed(1);
  console.log(`   ${dim("context")} ${cyan(bar)} ${bold(fmt(tokens))} tokens ${dim(`(${percent}% of 4M)`)}`);
}

function printContext(packed: PackResult): void {
  console.log();
  console.log(`   ${dim("files")}      ${bold(fmt(packed.files))}`);
  console.log(`   ${dim("lines")}      ${bold(fmt(packed.lines))}`);
  console.log(`   ${dim("commits")}    ${bold(fmt(packed.gitCommits))}`);
  console.log(
    `   ${dim("log files")}  ${bold(fmt(packed.logFiles))} ${dim(`(${fmt(packed.logLines)} lines${packed.logsTruncated ? ", truncated" : ""})`)}`,
  );
  console.log(`   ${dim("tokens")}     ${bold(fmt(packed.tokens))} ${dim("(estimated)")}`);
  meter(packed.tokens);
  console.log();
}

function overallVerdict(findings: TriagedFinding[]): OverallVerdict {
  const counts: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const finding of findings) counts[finding.snap.severity] += 1;
  const severity = SEVERITIES.find((candidate) => counts[candidate] > 0) ?? "LOW";
  const decision: Decision = findings.some((finding) => finding.snap.decision === "BLOCK_DEPLOY")
    ? "BLOCK_DEPLOY"
    : "ALLOW";
  return { decision, severity, counts };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return;
  }
  if (!options.repo) {
    usage();
    throw new Error("--repo is required");
  }

  banner();
  step(`Packing context from ${bold(path.resolve(options.repo))}`);
  if (options.logs) step(`Including runtime logs from ${bold(path.resolve(options.logs))}`);
  step(`Git history: last ${bold(String(options.commits))} commits`);

  const packed = await pack({
    repo: options.repo,
    logs: options.logs,
    commits: options.commits,
    maxTokens: options.maxTokens,
  });
  for (const warning of packed.warnings) warn(warning);
  printContext(packed);

  if (options.packOnly) {
    ok("Context packed (--pack-only, no model calls)");
    return;
  }

  const client = createSubqClient();
  const outDir = path.resolve(options.out ?? process.cwd());

  step(`Interrogating ${magenta(SAVANT_MODEL)} with the whole context...`);
  const savant = await runSavant(client, packed.xml);
  ok(
    `Savant returned ${bold(String(savant.findings.length))} findings ${dim(
      `(${fmt(savant.usage.promptTokens)} in / ${fmt(savant.usage.completionTokens)} out)`,
    )}`,
  );
  if (savant.findings.length === 0) warn("no findings; the report will contain the narrative only");
  printUsage(packed.tokens, savant.usage.promptTokens);

  step(`Triaging findings with ${magenta(SNAP_MODEL)}...`);
  const triaged = await triageFindings(savant.findings, (finding, index) => {
    console.log(`   ${dim(`${index + 1}/${savant.findings.length}`)} ${finding.id} ${finding.title.slice(0, 70)}`);
  });
  ok(`Triaged ${bold(String(triaged.length))} findings`);

  const overall = overallVerdict(triaged);
  await mkdir(outDir, { recursive: true });
  const reportPath = path.join(outDir, "forensics-report.md");
  const verdictPath = path.join(outDir, "forensics-verdict.json");
  await writeFile(reportPath, renderReport(packed, savant.narrative, triaged, overall, options, savant.usage.promptTokens), "utf8");
  await writeFile(
    verdictPath,
    `${JSON.stringify(renderVerdict(packed, triaged, overall, options, savant.usage.promptTokens), null, 2)}\n`,
    "utf8",
  );

  const color = overall.decision === "BLOCK_DEPLOY" ? red : green;
  console.log();
  console.log(`   ${bold("VERDICT")}  ${color(bold(overall.decision))}  ${dim(`highest severity ${overall.severity}`)}`);
  console.log(
    `   ${dim("counts")}   ${SEVERITIES.map((severity) => `${severity} ${overall.counts[severity]}`).join("  ")}`,
  );
  console.log();
  ok(`Report:  ${bold(reportPath)}`);
  ok(`Verdict: ${bold(verdictPath)}`);
}

function renderReport(
  packed: PackResult,
  narrative: string,
  findings: TriagedFinding[],
  overall: OverallVerdict,
  options: CliOptions,
  promptTokens: number,
): string {
  const lines: string[] = [];
  lines.push("# SubQ Forensics Report", "");
  lines.push(`- **Repository:** \`${path.resolve(options.repo ?? "")}\``);
  if (options.logs) lines.push(`- **Runtime logs:** \`${path.resolve(options.logs)}\``);
  lines.push(`- **Generated:** ${new Date().toISOString()}`);
  lines.push(`- **Models:** \`${SAVANT_MODEL}\` → \`${SNAP_MODEL}\``, "");

  lines.push("## Verdict", "");
  lines.push(`**${overall.decision}** · highest severity **${overall.severity}**`, "");
  lines.push("| severity | count |", "| --- | --- |");
  for (const severity of SEVERITIES) lines.push(`| ${severity} | ${overall.counts[severity]} |`);
  lines.push("");

  lines.push("## Context", "");
  lines.push("| metric | value |", "| --- | --- |");
  lines.push(`| files | ${fmt(packed.files)} |`);
  lines.push(`| lines | ${fmt(packed.lines)} |`);
  lines.push(`| git commits | ${fmt(packed.gitCommits)} |`);
  lines.push(`| log files | ${fmt(packed.logFiles)}${packed.logsTruncated ? " (truncated)" : ""} |`);
  lines.push(`| log lines | ${fmt(packed.logLines)} |`);
  lines.push(`| estimated tokens | ${fmt(packed.tokens)} |`);
  if (promptTokens > 0) lines.push(`| API prompt tokens | ${fmt(promptTokens)} |`);
  lines.push("");

  lines.push("## Findings", "");
  if (findings.length === 0) lines.push("_No findings._", "");
  findings.forEach((finding, index) => {
    lines.push(`### ${index + 1}. [${finding.snap.severity}] ${finding.title}`, "");
    lines.push(`- **Decision:** \`${finding.snap.decision}\` (confidence ${finding.snap.confidence})`);
    lines.push(`- **Location:** \`${finding.location}\``);
    if (finding.snap.reason) lines.push(`- **Snap rationale:** ${finding.snap.reason}`);
    lines.push("");
    if (finding.rootCause) lines.push("**Root cause**", "", finding.rootCause, "");
    if (finding.evidence.length > 0) {
      lines.push("**Evidence**", "");
      for (const entry of finding.evidence) lines.push(`- \`${entry}\``);
      lines.push("");
    }
    if (finding.patch) lines.push("**Proposed patch**", "", "```diff", finding.patch, "```", "");
  });

  lines.push("## Savant narrative", "", narrative || "_empty_", "");
  return lines.join("\n");
}

function renderVerdict(
  packed: PackResult,
  findings: TriagedFinding[],
  overall: OverallVerdict,
  options: CliOptions,
  promptTokens: number,
): object {
  return {
    tool: "savant-forensics",
    generatedAt: new Date().toISOString(),
    repo: path.resolve(options.repo ?? ""),
    logs: options.logs ? path.resolve(options.logs) : null,
    models: { savant: SAVANT_MODEL, snap: SNAP_MODEL },
    context: {
      files: packed.files,
      lines: packed.lines,
      gitCommits: packed.gitCommits,
      logFiles: packed.logFiles,
      logLines: packed.logLines,
      logsTruncated: packed.logsTruncated,
      estimatedTokens: packed.tokens,
      apiPromptTokens: promptTokens || null,
    },
    verdict: {
      decision: overall.decision,
      highestSeverity: overall.severity,
      counts: overall.counts,
    },
    findings: findings.map((finding) => ({
      id: finding.id,
      title: finding.title,
      location: finding.location,
      rootCause: finding.rootCause,
      evidence: finding.evidence,
      patch: finding.patch,
      savantSeverity: finding.severity,
      snap: finding.snap,
    })),
  };
}

main().catch((error: unknown) => {
  console.error(red(`error: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
});
