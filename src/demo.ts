import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pack } from "./packer.ts";

/**
 * Builds a small but realistic incident: a session service where a recent
 * "fix" changed the unit of `expiresAt`, an admin route checks the wrong role,
 * and the runtime logs show the resulting 401 storm and the authorization leak.
 */
const root = path.resolve("demo");
const repoDir = path.join(root, "repo");
const logsDir = path.join(root, "logs");

interface Commit {
  message: string;
  date: string;
  files: Record<string, string>;
}

const clockJs = `// Every time read goes through here so the unit is explicit.
export const nowMs = () => Date.now();
export const nowSec = () => Math.floor(Date.now() / 1000);
`;

const userStoreJs = `const users = new Map([
  [42, { id: 42, name: "Mai Tran", role: "user" }],
  [7, { id: 7, name: "Ops Bot", role: "admin" }],
]);

export const findUser = (id) => users.get(id) ?? null;
`;

const sessionV1 = `import { nowMs } from "../utils/clock.js";

const DEFAULT_TTL_SECONDS = 15 * 60;

export function createSession(user, ttlSeconds = DEFAULT_TTL_SECONDS) {
  return {
    userId: user.id,
    role: user.role || "guest",
    createdAt: nowMs(),
    // consumed by the HTTP middleware and by the sweeper job
    expiresAt: nowMs() + ttlSeconds * 1000,
  };
}

export function isExpired(session) {
  return nowMs() > session.expiresAt;
}
`;

const sessionV2 = sessionV1.replace("expiresAt: nowMs() + ttlSeconds * 1000,", "expiresAt: nowMs() + ttlSeconds,");

const middlewareJs = `import { isExpired } from "../auth/session.js";

export function requireSession(req, res, next) {
  const session = req.session;
  if (!session) {
    res.status(401).json({ error: "no session" });
    return;
  }
  if (isExpired(session)) {
    res.status(401).json({ error: "session expired" });
    return;
  }
  req.user = { id: session.userId, role: session.role };
  next();
}
`;

const sweeperJs = `import { nowSec } from "../utils/clock.js";

// Runs once a minute and drops expired sessions from the store.
export function sweep(store) {
  const cutoff = nowSec();
  const removed = store.sessions.filter((s) => s.expiresAt <= cutoff);
  store.sessions = store.sessions.filter((s) => s.expiresAt > cutoff);
  return removed.length;
}
`;

const serverV1 = `import { createSession } from "./auth/session.js";
import { requireSession } from "./api/middleware.js";
import { findUser } from "./db/userStore.js";
import { sweep } from "./jobs/sessionSweeper.js";

export function createApp() {
  const store = { sessions: [] };

  return {
    login(userId) {
      const user = findUser(userId) ?? { id: 0, role: "guest" };
      const session = createSession(user);
      store.sessions.push(session);
      return session;
    },
    profile(req, res) {
      req.session = store.sessions.find((s) => s.userId === req.userId);
      requireSession(req, res, () => res.json({ id: req.user.id, role: req.user.role }));
    },
    tick() {
      return sweep(store);
    },
  };
}
`;

const adminJs = `// Exports the user table. Admin only.
export function requireAdmin(req, res, next) {
  const user = req.user;
  if (!user) {
    res.status(401).end();
    return;
  }
  if (user.role !== "user") {
    next();
    return;
  }
  res.status(403).json({ error: "forbidden" });
}
`;

const serverV2 = serverV1.replace(
  `import { sweep } from "./jobs/sessionSweeper.js";`,
  `import { requireAdmin } from "./api/admin.js";
import { sweep } from "./jobs/sessionSweeper.js";`,
).replace(
  `    tick() {
      return sweep(store);
    },`,
  `    adminExport(req, res) {
      req.user = store.sessions.find((s) => s.userId === req.userId) ?? { role: "guest" };
      requireAdmin(req, res, () => res.json({ exported: 2 }));
    },
    tick() {
      return sweep(store);
    },`,
);

const packageJson = `{
  "name": "demo-session-service",
  "version": "1.4.2",
  "type": "module",
  "description": "Tiny session service used as the savant-forensics demo incident."
}
`;

const repoReadme = `# demo-session-service

Minimal session + admin service. Sessions are created at login, checked by the
HTTP middleware, and swept by a background job.
`;

const commits: Commit[] = [
  {
    message: "feat: session service skeleton",
    date: "2026-01-04T09:12:00Z",
    files: {
      "package.json": packageJson,
      "README.md": repoReadme,
      "src/utils/clock.js": clockJs,
      "src/db/userStore.js": userStoreJs,
      "src/auth/session.js": sessionV1,
      "src/api/middleware.js": middlewareJs,
      "src/jobs/sessionSweeper.js": sweeperJs,
      "src/server.js": serverV1,
    },
  },
  {
    message: "refactor: route every time read through clock helpers",
    date: "2026-01-19T14:40:00Z",
    files: {
      "src/jobs/sessionSweeper.js": sweeperJs.replace(
        "const cutoff = nowSec();",
        "// the sweeper works in seconds, like the stored TTL\n  const cutoff = nowSec();",
      ),
    },
  },
  {
    message: "fix: session ttl is already in seconds",
    date: "2026-02-10T17:05:00Z",
    files: {
      "src/auth/session.js": sessionV2,
    },
  },
  {
    message: "feat(admin): add user export endpoint",
    date: "2026-02-11T07:58:00Z",
    files: {
      "src/api/admin.js": adminJs,
      "src/server.js": serverV2,
    },
  },
];

const appLog = `2026-02-11T08:00:03.114Z INFO  boot config loaded env=prod version=1.4.2 pid=812
2026-02-11T08:00:03.220Z INFO  sweeper tick active=18 removed=0
2026-02-11T08:00:41.902Z INFO  login user=42 role=user session=9f3a1c ttl=900s
2026-02-11T08:00:41.905Z WARN  auth session 9f3a1c expired user=42 age=3ms
2026-02-11T08:00:41.906Z ERROR GET /api/profile 401 "session expired" user=42 ip=10.0.0.7
2026-02-11T08:00:42.331Z INFO  login user=42 role=user session=2b7e04 ttl=900s
2026-02-11T08:00:42.334Z WARN  auth session 2b7e04 expired user=42 age=3ms
2026-02-11T08:00:42.335Z ERROR GET /api/profile 401 "session expired" user=42 ip=10.0.0.7
2026-02-11T08:01:03.220Z INFO  sweeper tick active=18 removed=0
2026-02-11T08:01:10.776Z WARN  auth session 5c9d11 expired user=7 age=2ms
2026-02-11T08:01:10.777Z ERROR GET /api/profile 401 "session expired" user=7 ip=10.0.0.9
2026-02-11T08:02:03.221Z INFO  sweeper tick active=18 removed=0
2026-02-11T08:03:12.551Z ERROR GET /api/profile 401 "session expired" user=42 (x214 in 3m)
2026-02-11T08:04:03.222Z INFO  sweeper tick active=18 removed=0
2026-02-11T08:05:00.010Z WARN  auth 401 rate user=42 per_minute=71 threshold=60
2026-02-11T08:05:44.930Z INFO  login user=42 role=user session=77aa02 ttl=900s
2026-02-11T08:05:44.933Z WARN  auth session 77aa02 expired user=42 age=3ms
`;

const errorLog = `2026-02-11T08:06:12.784Z INFO  GET /admin/export 200 user=guest role=guest bytes=48211
2026-02-11T08:06:12.785Z WARN  audit admin export served actor=guest expected_role=admin
2026-02-11T08:09:31.442Z INFO  GET /admin/export 200 user=admin role=admin bytes=48211
2026-02-11T08:10:02.118Z ERROR unhandled rejection in session refresh
    at isExpired (src/auth/session.js:15:10)
    at requireSession (src/api/middleware.js:9:7)
    at profile (src/server.js:17:24)
2026-02-11T08:10:02.119Z ERROR process memory rss=412mb heapUsed=188mb
`;

function git(args: string[], date: string): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(repoDir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

async function main(): Promise<void> {
  console.log("Generating the demo incident...");
  await rm(root, { recursive: true, force: true });
  await mkdir(repoDir, { recursive: true });
  await mkdir(path.join(logsDir, "api"), { recursive: true });

  git(["init", "-q", "-b", "main"], commits[0].date);
  git(["config", "user.name", "Savant Demo"], commits[0].date);
  git(["config", "user.email", "demo@savant.local"], commits[0].date);

  for (const commit of commits) {
    await writeFiles(commit.files);
    git(["add", "-A"], commit.date);
    git(["commit", "-q", "-m", commit.message], commit.date);
    console.log(`  commit: ${commit.message}`);
  }

  await writeFile(path.join(logsDir, "app-2026-02-11.log"), appLog, "utf8");
  await writeFile(path.join(logsDir, "api", "errors-2026-02-11.log"), errorLog, "utf8");

  const packed = await pack({ repo: repoDir, logs: logsDir, commits: 10 });
  console.log();
  console.log(`Demo data written to ${root}`);
  console.log(`  files: ${packed.files}  lines: ${packed.lines}  commits: ${packed.gitCommits}  logs: ${packed.logLines} lines`);
  console.log(`  packed context: ~${packed.tokens.toLocaleString("en-US")} tokens`);
  console.log();
  console.log("Next:");
  console.log("  npm run demo:run            # full investigation (needs SUBQ_API_KEY)");
  console.log("  npm run pack -- --repo demo/repo --logs demo/logs");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
