import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { estimateTokens, pack } from "../src/packer.ts";
import { parseFindings, verdictFromAnswers } from "../src/subq.ts";

test("estimateTokens rounds up at ~3.2 chars per token", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abc"), 1);
  assert.equal(estimateTokens("abcd"), 2);
});

test("pack numbers lines and skips binaries and lockfiles", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "savant-"));
  await writeFile(path.join(dir, "a.js"), "const x = 1;\nconst y = 2;\n");
  await writeFile(path.join(dir, "package-lock.json"), "{}");
  await writeFile(path.join(dir, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));

  const result = await pack({ repo: dir, commits: 1 });

  assert.equal(result.files, 1);
  assert.equal(result.lines, 2);
  assert.match(result.xml, /<file path="a\.js" lines="2">\n1 \| const x = 1;\n2 \| const y = 2;\n<\/file>/);
  assert.doesNotMatch(result.xml, /package-lock|image\.png/);
  assert.ok(result.warnings.some((warning) => warning.includes("git history")));
});

test("parseFindings reads the fenced json block", () => {
  const text = [
    "Root cause: [src/session.js:8]",
    "```json",
    JSON.stringify({ findings: [{ id: "F1", title: "ttl unit mismatch", severity: "high", location: "src/session.js:8", evidence: ["src/session.js:8"] }] }),
    "```",
  ].join("\n");

  const findings = parseFindings(text);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, "F1");
  assert.equal(findings[0].severity, "HIGH");
});

test("verdictFromAnswers maps Snap answers to a verdict", () => {
  const finding = { id: "F1", title: "t", severity: "HIGH", location: "a:1", rootCause: "", evidence: [], patch: "", raw: "" };
  assert.deepEqual(
    verdictFromAnswers(finding, {
      severity: { type: "choice", choice: "CRITICAL", probabilities: { CRITICAL: 0.9 }, confidence: 0.8 },
      block: { type: "noul", noul: 0.95 },
    }),
    { severity: "CRITICAL", decision: "BLOCK_DEPLOY", reason: "Snap: CRITICAL with p=0.90; block probability 0.95.", confidence: 0.8 },
  );
  assert.equal(verdictFromAnswers(finding, {}).severity, "HIGH");
  assert.equal(verdictFromAnswers(finding, {}).decision, "ALLOW");
});
