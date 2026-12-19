import OpenAI from "openai";

export const SUBQ_BASE_URL = process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1";
export const SAVANT_MODEL = process.env.SUBQ_SAVANT_MODEL ?? "subq-savant-1.4";
export const SNAP_MODEL = process.env.SUBQ_SNAP_MODEL ?? "subq-snap-latest";

export const SEVERITIES: Severity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];

export type Severity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
export type Decision = "BLOCK_DEPLOY" | "ALLOW";

export interface Finding {
  id: string;
  title: string;
  severity: string;
  location: string;
  rootCause: string;
  evidence: string[];
  patch: string;
  raw: string;
}

export interface SnapVerdict {
  severity: Severity;
  decision: Decision;
  reason: string;
  confidence: number;
}

export interface TriagedFinding extends Finding {
  snap: SnapVerdict;
}

export interface SavantResult {
  narrative: string;
  findings: Finding[];
  usage: { promptTokens: number; completionTokens: number };
}

type Message = { role: "system" | "user" | "assistant"; content: string };

export function createSubqClient(): OpenAI {
  const apiKey = process.env.SUBQ_API_KEY;
  if (!apiKey) {
    throw new Error(
      "SUBQ_API_KEY is not set. Export it first, or use --pack-only to inspect the packed context without calling the models.",
    );
  }
  return new OpenAI({ apiKey, baseURL: SUBQ_BASE_URL, timeout: 30 * 60 * 1000, maxRetries: 2 });
}

async function complete(
  client: OpenAI,
  model: string,
  messages: Message[],
): Promise<{ text: string; usage: { promptTokens: number; completionTokens: number } }> {
  // No temperature override: SubQ models reject values they do not support.
  const completion = await client.chat.completions.create({ model, messages });
  return {
    text: completion.choices[0]?.message?.content ?? "",
    usage: {
      promptTokens: completion.usage?.prompt_tokens ?? 0,
      completionTokens: completion.usage?.completion_tokens ?? 0,
    },
  };
}

const SAVANT_SYSTEM = `You are a senior software forensics engineer investigating a production incident.
You receive the COMPLETE repository source, its recent git history and its runtime logs in one XML document. Nothing was retrieved, ranked or chunked, so every file and every line is available to you.
Reason only from evidence inside the document. Correlate log symptoms with commits and with code that lives in other files. Follow data across file boundaries: units, formats, defaults, null handling, error propagation and authorization checks.`;
const SAVANT_TASK = `<task>
1. Start from the abnormal runtime log lines and work backwards to the code path that produces each one.
2. Correlate those paths with the recent commits: what changed, and which other files depend on the changed behaviour?
3. Hunt for cross-file logic bugs and security holes (authorization bypass, unit or format mismatches, race conditions, off-by-one, swallowed errors), not style issues.
4. Report only what the evidence supports. Cite every claim as [path:line].

Output format (strict):
- A short markdown narrative (at most ~40 lines) describing the incident chain.
- Then exactly ONE fenced json block, as the last thing you write:
\`\`\`json
{"findings":[{"id":"F1","title":"...","severity":"CRITICAL|HIGH|MEDIUM|LOW","location":"path/to/file.ext:123","root_cause":"...","evidence":["path/to/file.ext:123 - why it matters"],"patch":"unified diff or precise edit instructions","confidence":0.0}]}
\`\`\`
Write in the language of the repository README when it is clearly not English, otherwise English.
</task>`;

export async function runSavant(client: OpenAI, contextXml: string): Promise<SavantResult> {
  const { text, usage } = await complete(client, SAVANT_MODEL, [
    { role: "system", content: SAVANT_SYSTEM },
    { role: "user", content: `${contextXml}\n\n${SAVANT_TASK}` },
  ]);
  return { narrative: stripFindingsBlock(text), findings: parseFindings(text), usage };
}

export function parseFindings(text: string): Finding[] {
  const candidates: string[] = [];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) candidates.push(match[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));

  for (const candidate of candidates.reverse()) {
    try {
      const findings = coerceFindings(JSON.parse(candidate));
      if (findings && findings.length > 0) return findings;
    } catch {
      // try the next candidate
    }
  }

  const narrative = text.trim();
  if (!narrative) return [];
  return [
    {
      id: "F1",
      title: "Unstructured Savant output",
      severity: "MEDIUM",
      location: "n/a",
      rootCause: narrative.slice(0, 4000),
      evidence: [],
      patch: "",
      raw: narrative,
    },
  ];
}

export function stripFindingsBlock(text: string): string {
  return text.replace(/```(?:json)?\s*\{[\s\S]*?```/g, "").trim();
}

function coerceFindings(value: unknown): Finding[] | null {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? ((value as Record<string, unknown>).findings ?? (value as Record<string, unknown>).issues)
      : null;
  if (!Array.isArray(list)) return null;
  return list.map((item, index) => normalizeFinding(item, index));
}

function normalizeFinding(item: unknown, index: number): Finding {
  const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
  const str = (key: string, fallback = ""): string =>
    typeof record[key] === "string" ? (record[key] as string) : fallback;
  const evidence = Array.isArray(record.evidence)
    ? record.evidence.map((entry) => String(entry))
    : str("evidence")
      ? [str("evidence")]
      : [];
  return {
    id: str("id", `F${index + 1}`),
    title: str("title", `Finding ${index + 1}`),
    severity: str("severity", "MEDIUM").toUpperCase(),
    location: str("location", evidence[0] ?? "n/a"),
    rootCause: str("root_cause", str("rootCause", str("description"))),
    evidence,
    patch: str("patch", str("fix")),
    raw: JSON.stringify(item),
  };
}

export interface SnapAnswer {
  type?: string;
  noul?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

interface DecideResult {
  answers: Record<string, SnapAnswer>;
  inputTokens: number;
}

/** Snap is a decision model, not a chat model: it answers typed questions about a state. */
async function decide(state: unknown, questions: Record<string, unknown>): Promise<DecideResult> {
  const apiKey = process.env.SUBQ_API_KEY;
  if (!apiKey) throw new Error("SUBQ_API_KEY is not set.");
  const response = await fetch(`${SUBQ_BASE_URL.replace(/\/$/, "")}/systemone`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: SNAP_MODEL, state, questions }),
    signal: AbortSignal.timeout(5 * 60_000),
  });
  if (!response.ok) {
    throw new Error(`Snap request failed (${response.status}): ${(await response.text()).slice(0, 500)}`);
  }
  const body = (await response.json()) as {
    answers?: Record<string, SnapAnswer>;
    usage?: { input_tokens?: number };
  };
  return { answers: body.answers ?? {}, inputTokens: body.usage?.input_tokens ?? 0 };
}

const SNAP_QUESTIONS = {
  severity: {
    type: "choice",
    instructions: "How severe is this finding for a production release?",
    criteria: {
      CRITICAL: "Exploitable now: authorization bypass, data loss, or every user affected.",
      HIGH: "Serious cross-file bug or security hole likely to hit real users.",
      MEDIUM: "Real bug with limited impact or a weak exploit path.",
      LOW: "Informational, speculative, or already mitigated.",
    },
  },
  block: { type: "noul", instructions: "Should this finding block deployment?" },
};

export async function triageFinding(finding: Finding): Promise<SnapVerdict> {
  const { answers } = await decide(
    {
      id: finding.id,
      title: finding.title,
      location: finding.location,
      root_cause: finding.rootCause,
      evidence: finding.evidence,
      patch: finding.patch,
      savant_severity: finding.severity,
    },
    SNAP_QUESTIONS,
  );
  return verdictFromAnswers(finding, answers);
}

export function verdictFromAnswers(finding: Finding, answers: Record<string, SnapAnswer>): SnapVerdict {
  const severityAnswer = answers.severity ?? {};
  const claimed = String(severityAnswer.choice ?? "").toUpperCase() as Severity;
  const fallback = (finding.severity ?? "").toUpperCase() as Severity;
  const severity = SEVERITIES.includes(claimed) ? claimed : SEVERITIES.includes(fallback) ? fallback : "MEDIUM";
  const blockProbability = typeof answers.block?.noul === "number" ? answers.block.noul : 0;
  const probability = severityAnswer.probabilities?.[severity] ?? 0;
  return {
    severity,
    decision: blockProbability >= 0.5 ? "BLOCK_DEPLOY" : "ALLOW",
    reason: `Snap: ${severity} with p=${probability.toFixed(2)}; block probability ${blockProbability.toFixed(2)}.`,
    confidence: Math.round((severityAnswer.confidence ?? probability) * 100) / 100,
  };
}

export async function triageFindings(
  findings: Finding[],
  onProgress?: (finding: Finding, index: number) => void,
): Promise<TriagedFinding[]> {
  const triaged: TriagedFinding[] = [];
  for (let index = 0; index < findings.length; index += 1) {
    onProgress?.(findings[index], index);
    const snap = await triageFinding(findings[index]);
    triaged.push({ ...findings[index], snap });
  }
  return triaged;
}
