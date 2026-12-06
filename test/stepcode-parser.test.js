const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  parseStepCodeIncremental,
  resolveStepCodeAgentDir,
  resolveStepCodeSessionFiles,
  resolveStepCodeSessionsDir,
} = require("../src/lib/rollout");
const { computeRowCost, ensurePricingLoaded } = require("../src/lib/pricing");
const { cmdSync } = require("../src/commands/sync");
const { withHome } = require("./helpers/with-home");

async function readJsonLines(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function latestRows(rows) {
  const latest = new Map();
  for (const row of rows) latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  return [...latest.values()];
}

function sessionHeader(cwd) {
  return JSON.stringify({
    type: "session",
    version: 3,
    id: "01a24ab7-8a98-75a4-bc45-d4c901f88df8",
    timestamp: "2026-12-06T09:37:52.280Z",
    cwd,
  });
}

function assistantLine({
  id,
  model = "step-5",
  provider = "step",
  input,
  output,
  cacheRead = 0,
  cacheWrite = 0,
  reasoning = 0,
  totalTokens,
  timestamp,
  imported,
}) {
  return JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    ...(imported ? { imported } : {}),
    message: {
      role: "assistant",
      api: "openai-completions",
      provider,
      model,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        totalTokens: totalTokens ?? input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp,
    },
  });
}

async function writeSession(sessionsDir, { dirName, fileName, lines }) {
  const dir = path.join(sessionsDir, dirName);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

async function setup() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-stepcode-"));
  const sessionsDir = path.join(home, ".stepcode", "agent", "sessions");
  return {
    home,
    sessionsDir,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TOKENTRACKER_STEPCODE_HOME: path.join(home, ".stepcode"),
    },
    queuePath: path.join(home, "queue.jsonl"),
    cleanup: () => fs.rm(home, { recursive: true, force: true }),
  };
}

test("StepCode resolvers honor its native and TokenTracker path overrides", async () => {
  const home = path.join(os.tmpdir(), "stepcode-home");
  assert.equal(resolveStepCodeAgentDir({ HOME: home }), path.join(home, ".stepcode", "agent"));
  assert.equal(
    resolveStepCodeAgentDir({
      HOME: home,
      STEPCODE_CONFIG_DIR: "step-data",
    }),
    path.join(home, "step-data", "agent"),
  );
  assert.equal(
    resolveStepCodeAgentDir({
      HOME: home,
      STEP_CODING_AGENT_DIR: path.join(home, "native-agent"),
    }),
    path.join(home, "native-agent"),
  );
  assert.equal(
    resolveStepCodeSessionsDir({
      HOME: home,
      STEP_CODING_AGENT_DIR: path.join(home, "native-agent"),
      STEP_CODING_AGENT_SESSION_DIR: path.join(home, "native-sessions"),
    }),
    path.join(home, "native-sessions"),
  );
  assert.equal(
    resolveStepCodeSessionsDir({
      HOME: home,
      TOKENTRACKER_STEPCODE_SESSION_DIR: path.join(home, "tracker-sessions"),
    }),
    path.join(home, "tracker-sessions"),
  );
});

test("resolveStepCodeSessionFiles discovers cwd and imported JSONL files", async () => {
  const ctx = await setup();
  try {
    const main = await writeSession(ctx.sessionsDir, {
      dirName: "--work-repo--",
      fileName: "2026-12-06T09-37-52-280Z_session.jsonl",
      lines: [sessionHeader("E:/work/repo")],
    });
    const imported = await writeSession(ctx.sessionsDir, {
      dirName: "imported",
      fileName: "imported.jsonl",
      lines: [sessionHeader("E:/imported")],
    });
    await fs.mkdir(path.join(ctx.sessionsDir, "--work-repo--", "tool-output"), { recursive: true });
    await fs.writeFile(
      path.join(ctx.sessionsDir, "--work-repo--", "tool-output", "tool.txt"),
      "not a session",
      "utf8",
    );

    assert.deepEqual(resolveStepCodeSessionFiles(ctx.env), [imported, main].sort((a, b) => a.localeCompare(b)));
  } finally {
    await ctx.cleanup();
  }
});

test("parseStepCodeIncremental records StepCode usage without double-counting reasoning", async () => {
  const ctx = await setup();
  try {
    const ts = Date.UTC(2026, 11, 6, 9, 37, 55);
    const filePath = await writeSession(ctx.sessionsDir, {
      dirName: "--work-repo--",
      fileName: "session.jsonl",
      lines: [
        sessionHeader("E:/work/repo"),
        assistantLine({
          id: "step-1",
          input: 16_972,
          output: 171,
          cacheRead: 1_536,
          cacheWrite: 0,
          reasoning: 126,
          totalTokens: 18_679,
          timestamp: ts,
        }),
        assistantLine({
          id: "step-2",
          input: 271,
          output: 90,
          cacheRead: 18_432,
          cacheWrite: 4,
          reasoning: 8,
          totalTokens: 18_797,
          timestamp: ts + 60_000,
        }),
      ],
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    const opts = {
      sessionFiles: [filePath],
      cursors,
      queuePath: ctx.queuePath,
      env: ctx.env,
    };

    const first = await parseStepCodeIncremental(opts);
    assert.equal(first.eventsAggregated, 2);

    const [row] = latestRows(await readJsonLines(ctx.queuePath));
    assert.equal(row.source, "stepcode");
    assert.equal(row.model, "step-5");
    assert.equal(row.input_tokens, 16_972 + 271);
    assert.equal(row.output_tokens, 171 + 90);
    assert.equal(row.cached_input_tokens, 1_536 + 18_432);
    assert.equal(row.cache_creation_input_tokens, 4);
    assert.equal(row.reasoning_output_tokens, 126 + 8);
    assert.equal(row.total_tokens, 18_679 + 18_797);
    assert.equal(row.hour_start, "2026-12-06T09:30:00.000Z");
    assert.equal(row.conversation_count, 2);
    assert.deepEqual(cursors.stepCode.seenIds, ["step-1", "step-2"]);

    const second = await parseStepCodeIncremental(opts);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal((await readJsonLines(ctx.queuePath)).length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test("parseStepCodeIncremental skips imported history and dedupes copied fork ids", async () => {
  const ctx = await setup();
  try {
    const ts = Date.UTC(2026, 11, 6, 10, 0, 0);
    const source = await writeSession(ctx.sessionsDir, {
      dirName: "--work-repo--",
      fileName: "source.jsonl",
      lines: [
        sessionHeader("E:/work/repo"),
        assistantLine({ id: "shared-copy", input: 100, output: 20, timestamp: ts }),
      ],
    });
    const fork = await writeSession(ctx.sessionsDir, {
      dirName: "--work-fork--",
      fileName: "fork.jsonl",
      lines: [
        sessionHeader("E:/work/fork"),
        assistantLine({ id: "shared-copy", input: 100, output: 20, timestamp: ts }),
        assistantLine({ id: "fork-only", input: 7, output: 3, timestamp: ts + 60_000 }),
        JSON.stringify({
          type: "custom",
          id: "lineage-1",
          parentId: "fork-only",
          timestamp: new Date(ts + 60_000).toISOString(),
          customType: "step.usage_lineage",
          data: { version: 1, sessionId: "owner", origins: {} },
        }),
      ],
    });
    const imported = await writeSession(ctx.sessionsDir, {
      dirName: "imported",
      fileName: "codex-import.jsonl",
      lines: [
        sessionHeader("E:/work/imported"),
        assistantLine({
          id: "imported-1",
          input: 50,
          output: 10,
          timestamp: ts,
          imported: { source: "codex", sessionId: "codex-source", itemId: "item-1" },
        }),
      ],
    });

    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseStepCodeIncremental({
      sessionFiles: [imported, source, fork],
      cursors,
      queuePath: ctx.queuePath,
      env: ctx.env,
    });

    const [row] = latestRows(await readJsonLines(ctx.queuePath));
    assert.equal(row.source, "stepcode");
    assert.equal(row.input_tokens, 107);
    assert.equal(row.output_tokens, 23);
    assert.equal(row.total_tokens, 130);
    assert.equal(row.conversation_count, 2);
    assert.equal(cursors.stepCode.seenIds.includes("imported-1"), false);
  } finally {
    await ctx.cleanup();
  }
});

test("StepCode reasoning is informational and folds into output for cost", async () => {
  await ensurePricingLoaded();
  const base = {
    source: "stepcode",
    model: "claude-opus-5",
    input_tokens: 1_000,
    output_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const withoutReasoning = computeRowCost({ ...base, reasoning_output_tokens: 0 });
  const withReasoning = computeRowCost({ ...base, reasoning_output_tokens: 500 });
  assert.ok(withoutReasoning > 0);
  assert.equal(withReasoning, withoutReasoning);
});

test("cmdSync source-scope collects StepCode once and commits its cursor", async () => {
  const ctx = await setup();
  const previousHome = process.env.TOKENTRACKER_STEPCODE_HOME;
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  const restoreHome = withHome(ctx.home);
  try {
    process.env.TOKENTRACKER_STEPCODE_HOME = ctx.env.TOKENTRACKER_STEPCODE_HOME;
    process.env.TOKENTRACKER_WSL_MODE = "native-only";
    const ts = Date.UTC(2026, 11, 6, 11, 5, 0);
    await writeSession(ctx.sessionsDir, {
      dirName: "--sync-repo--",
      fileName: "sync.jsonl",
      lines: [
        sessionHeader("E:/work/sync-repo"),
        assistantLine({
          id: "sync-1",
          input: 10,
          output: 5,
          cacheRead: 85,
          reasoning: 3,
          totalTokens: 100,
          timestamp: ts,
        }),
      ],
    });

    const diagnostics = {};
    await cmdSync(["--auto", "--from-notify", "--source=stepcode"], {
      home: ctx.home,
      cursorStoreOptions: { forceV2: true },
      diagnostics,
    });
    assert.equal(diagnostics.cursor_commits, 1);

    const trackerDir = path.join(ctx.home, ".tokentracker", "tracker");
    const rows = latestRows(await readJsonLines(path.join(trackerDir, "queue.jsonl")));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, "stepcode");
    assert.equal(rows[0].total_tokens, 100);

    const queueBefore = await fs.readFile(path.join(trackerDir, "queue.jsonl"), "utf8");
    const second = {};
    await cmdSync(["--auto", "--from-notify", "--source=stepcode"], {
      home: ctx.home,
      cursorStoreOptions: { forceV2: true },
      diagnostics: second,
    });
    assert.equal(second.cursor_commits, 0);
    assert.equal(await fs.readFile(path.join(trackerDir, "queue.jsonl"), "utf8"), queueBefore);
  } finally {
    restoreHome();
    if (previousHome === undefined) delete process.env.TOKENTRACKER_STEPCODE_HOME;
    else process.env.TOKENTRACKER_STEPCODE_HOME = previousHome;
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
    await ctx.cleanup();
  }
});
