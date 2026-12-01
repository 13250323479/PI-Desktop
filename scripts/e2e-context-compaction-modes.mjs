/** Real Rust Host persistence + production sidecar + localhost Chat Completions SSE. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { OfflineSidecar, isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";
import { beginTurn, endTurn } from "./e2e/session.mjs";
import { TurnEventPipeline } from "../packages/host-runtime/dist/turn-events.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: {
  bundle: { type: "string" }, "host-binary": { type: "string" },
  "fixture-dir": { type: "string" }, "keep-artifacts": { type: "boolean", default: false },
  preflight: { type: "boolean", default: false },
} });
const bundle = resolve(values.bundle ?? join(root, "packages/agent-runtime/dist-bundle/sidecar.js"));
const hostBinary = values["host-binary"] ? resolve(values["host-binary"]) : resolveHostBinary();
const CODEX_PROMPT = "You are performing a CONTEXT CHECKPOINT COMPACTION";
const MODEL = "context-compaction-local-fixture";
const TOOL_COMMAND = "printf 'executed\\n' >> tool-executions.txt; printf 'COMPACTION_TOOL_RESULT\\n'";
const text = (message) => typeof message?.content === "string" ? message.content
  : (message?.content ?? []).map((part) => part.text ?? "").join("\n");
const occurrences = (body, marker) => JSON.stringify(body).split(marker).length - 1;
const classify = (body) => text(body.messages?.at(-1)).startsWith(CODEX_PROMPT) ? "codex"
  : body.messages?.some((message) => text(message).includes("<conversation>")) ? "default" : "turn";

// Run the launch resolver inside a clean process: its instruction loader consults HOME.
async function isolatedRun() {
  await access(bundle);
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-compaction-modes-"));
  const env = await isolatedEnv(directory);
  let child;
  let timer;
  let killTimer;
  try {
    const args = [fileURLToPath(import.meta.url), "--fixture-dir", directory, "--bundle", bundle,
      "--host-binary", hostBinary, ...(values.preflight ? ["--preflight"] : [])];
    child = spawn(process.execPath, args, { cwd: directory, env, stdio: "inherit" });
    const result = new Promise((done, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => done({ code, signal }));
    });
    timer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    }, 180_000);
    const { code, signal } = await result;
    assert.equal(code, 0, `compaction fixture failed (${signal ?? code}); artifacts: ${directory}`);
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (values["keep-artifacts"]) console.log(`Artifacts: ${directory}`);
    else await rm(directory, { recursive: true, force: true });
  }
}

class PersistentSidecar extends OfflineSidecar {
  constructor(child, directory, host, sessionIds, activeTurns) {
    let sidecar;
    const allowed = new Set([
      "session.get", "session.appendMessage", "session.appendCompaction", "project.instructions.resolve",
      "tools.fileBatchCapabilities", "tools.abort", "plans.abort", "app.health", "workspace.get", "tools.list",
      "tools.execute",
    ]);
    super(child, directory, async (method, params) => {
      assert.ok(allowed.has(method), `Unexpected sidecar Host method: ${method}`);
      if (params?.sessionId) assert.ok(sessionIds.has(params.sessionId), "foreign session in Host proxy");
      if (method === "session.get") assert.ok(sessionIds.has(params.id), "foreign session read");
      if (method === "tools.execute") {
        assert.equal(params.toolName, "Bash", "only the fixture command may execute");
        assert.equal(params.args.command, TOOL_COMMAND);
      }
      // message_end notifications precede checkpoint RPCs on stdout. Flush their
      // durable writes before allowing Host to validate a checkpoint's anchor.
      await sidecar.flush();
      return host.call(method, params);
    }, 30_000);
    sidecar = this;
    this.realHost = host;
    this.sessionIds = sessionIds;
    this.pipeline = new TurnEventPipeline({
      getHost: () => host,
      ownership: { activeTurnId: id => activeTurns.get(id), isStaleTerminalEvent: () => false,
        finishTurn: async () => {} },
      emit: () => {},
      log: (level, message) => { if (level !== "info") this.fail(new Error(`event persistence: ${message}`)); },
    });
  }

  async receive(line) {
    const frame = JSON.parse(line);
    if (frame.method === "agent.diagnostic") return;
    if (frame.method === "agent.event") {
      assert.ok(this.sessionIds.has(frame.params.sessionId), "foreign session event");
      this.pipeline.handle(frame.params);
    }
    await super.receive(line);
  }

  async flush() {
    for (const id of this.sessionIds) await this.pipeline.flushCheckpoint(id);
    await this.waitFor(() => this.pipeline.pendingWrites() === 0, "event persistence drain");
    this.check();
  }

  async stop() {
    await super.stop();
    await this.pipeline.dispose();
  }
}

function assertProjection(body, users, summary, newest) {
  const messages = body.messages;
  const indexes = users.map((user) => messages.findIndex((message) => message.role === "user" && text(message).includes(user)));
  assert.ok(indexes.every((index) => index >= 0), "all retained user texts must reach the provider");
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), "retained users must be chronological");
  assert.equal(new Set(indexes).size, users.length, "retained users remain distinct messages");
  const summaryIndex = messages.findIndex((message) => text(message).includes(summary));
  assert.ok(summaryIndex > indexes.at(-1), "handoff must follow retained users");
  assert.equal(occurrences(messages, summary), 1, "handoff must appear exactly once");
  if (newest) {
    assert.ok(messages.findIndex((message) => message.role === "user" && text(message).includes(newest)) > summaryIndex,
      "new prompt must follow the handoff");
  }
}

async function journey(directory) {
  assert.equal(process.env.PI_SCRATCH_DIR, directory, "internal worker requires an isolated scratch environment");
  assert.equal(process.env.HOME, join(directory, "home"), "internal worker must not use the user's home");
  // Import after process isolation; use the owning Host's public launch resolver.
  const { createHeadlessLaunchResolver } = await import("../packages/host-runtime/dist/launch-resolver.js");
  const { PROTOCOL_VERSION } = await import("../packages/shared/dist/index.js");
  const env = await isolatedEnv(directory);
  const workspace = join(directory, "workspace");
  await mkdir(workspace, { recursive: true });
  const host = new Host(hostBinary, env.PI_DESKTOP_DATA_DIR, { env, quiet: true });
  const sessionIds = new Set();
  const activeTurns = new Map();
  const requests = [];
  const pendingReplies = [];
  const passed = [];
  let gatewayFailure;
  let sidecar;
  let sidecarGeneration = 0;
  let summarySerial = 0;
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions", "only local Chat Completions is supported");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      assert.equal(body.model, MODEL);
      assert.equal(body.stream, true);
      const reply = pendingReplies.shift();
      assert.ok(reply, "unexpected model request");
      assert.equal(classify(body), reply.kind, `expected ${reply.kind} request`);
      await reply.check?.(body);
      if (reply.kind !== "turn") {
        assert.ok(!body.tools?.length, "summary must not expose executable tools");
        assert.equal(body.previous_response_id, undefined, "summary must not use server continuation");
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const base = { id: `fixture-${requests.length}`, object: "chat.completion.chunk",
        created: 1_800_000_000, model: MODEL };
      const chunk = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }] });
      const delta = reply.tool ? { tool_calls: [{ index: 0, id: "fixture-bash-once", type: "function",
        function: { name: "Bash", arguments: JSON.stringify({ command: TOOL_COMMAND }) } }] } : { content: reply.text };
      const usage = { prompt_tokens: reply.tokens ?? 1_000, completion_tokens: 20,
        total_tokens: (reply.tokens ?? 1_000) + 20 };
      for (const event of [chunk({ role: "assistant", content: "" }), chunk(delta),
        chunk({}, reply.tool ? "tool_calls" : "stop"), { ...base, choices: [], usage }]) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    })().catch((error) => {
      gatewayFailure ??= error;
      if (!response.headersSent) response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Local fixture assertion failed", type: "invalid_request_error" } }));
      sidecar?.fail(error);
    });
  });
  const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: env.PI_DESKTOP_DATA_DIR,
    log: (level, message) => { if (level === "warn") throw new Error(`launch resolver: ${message}`); } });
  const check = () => {
    if (gatewayFailure) throw gatewayFailure;
    sidecar?.check();
  };
  const settings = () => host.call("settings.get");
  const detail = async (id) => (await host.call("session.get", { id })).session;
  const launch = async (id, mode, turnId) => {
    const resolved = await resolver.resolve(id, await detail(id), await settings(), turnId ? { turnId } : {});
    assert.equal(resolved.sidecarParams.contextCompactionMode, mode, "Host setting must reach sidecar launch");
    assert.equal(resolved.sidecarParams.provider.baseUrl, baseUrl);
    return resolved.sidecarParams;
  };
  const startSidecar = async () => {
    const logs = join(directory, `sidecar-${++sidecarGeneration}`);
    await mkdir(logs);
    const child = spawn(process.execPath, [bundle], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    sidecar = new PersistentSidecar(child, logs, host, sessionIds, activeTurns);
    assert.equal((await sidecar.call("sidecar.health")).ok, true);
  };
  const assertRepliesConsumed = () => {
    check();
    assert.equal(pendingReplies.length, 0, "expected provider requests did not occur");
  };
  const prompt = async (id, content, mode, replies = [{ kind: "turn", text: `ANSWER_${content}` }]) => {
    const turnId = await beginTurn(host, id);
    activeTurns.set(id, turnId);
    let status = "failed";
    try {
      const params = await launch(id, mode, turnId);
      const userMessageId = randomUUID();
      await host.call("session.appendMessage", { sessionId: id, turnId, message: {
        id: userMessageId, role: "user", content, status: "complete", createdAt: new Date().toISOString(),
      } });
      pendingReplies.push(...replies);
      const first = sidecar.events.length;
      assert.equal((await sidecar.call("agent.prompt", { ...params, userMessageId, content })).accepted, true);
      await sidecar.waitFor(() => sidecar.events.slice(first).some((entry) =>
        entry.turnId === turnId && entry.event.type === "agent_end"), "prompt completion");
      await sidecar.waitFor(async () => !(await sidecar.call("agent.getStatus", { sessionId: id })).status.isRunning,
        "runtime idle");
      await sidecar.flush();
      assertRepliesConsumed();
      status = "completed";
    } finally {
      await endTurn(host, turnId, status);
      activeTurns.delete(id);
    }
  };
  const compact = async (id, mode, inspect) => {
    const before = await detail(id);
    const summary = `HANDOFF_${++summarySerial}_UNIQUE`;
    pendingReplies.push({ kind: mode, text: summary, check: inspect });
    assert.equal((await sidecar.call("agent.compact", await launch(id, mode))).accepted, true);
    await sidecar.flush();
    assertRepliesConsumed();
    const after = await detail(id);
    assert.deepEqual(after.messages, before.messages, "compaction must not rewrite the full transcript");
    assert.ok(after.compaction.summary.includes(summary));
    assert.equal(after.compactions.length, (before.compactions?.length ?? 0) + 1);
    if (mode === "codex") assert.equal(after.compaction.details.compactionMode, "codex");
    else assert.notEqual(after.compaction.details?.compactionMode, "codex");
    return { summary, checkpoint: after.compaction };
  };
  const stopForSignal = () => {
    sidecar?.fail(new Error("fixture interrupted"));
    server.closeAllConnections();
    void host.stop().catch((error) => sidecar?.fail(error));
  };
  process.once("SIGTERM", stopForSignal);
  const deadline = setTimeout(stopForSignal, 150_000);
  let baseUrl;
  try {
    await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
    baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await host.start(PROTOCOL_VERSION);
    assert.equal((await settings()).contextCompactionMode, "default", "fresh profile defaults to existing behavior");
    await host.call("workspace.set", { path: workspace });
    const { provider } = await host.call("providers.create", {
      name: "Context compaction localhost fixture", vendorKey: "custom", type: "openai_compatible",
      protocol: "openai_compatible", baseUrl, authKind: "none", defaultModelId: MODEL,
      models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: "off" }],
      apiStyle: "chat_completions",
    });
    const create = async (title) => {
      const { session } = await host.call("session.create", { title, mode: "agent", projectPath: workspace,
        providerId: provider.id, modelId: MODEL });
      sessionIds.add(session.id);
      await host.call("session.configure", { id: session.id, mode: "agent", permissionMode: "auto" });
      return session.id;
    };
    const id = await create("Compaction mode journey");
    await launch(id, "default");
    await startSidecar();
    if (values.preflight) {
      console.log(JSON.stringify({ preflight: "passed", hostBinary, bundle, modelRequests: 0 }));
      return;
    }
    await prompt(id, "USER_ALPHA", "default");
    await prompt(id, "USER_BETA", "default");
    await host.call("settings.set", { contextCompactionMode: "codex" });
    await host.call("settings.set", { enterToSend: false });
    await assert.rejects(host.call("settings.set", { contextCompactionMode: "invalid-mode" }));
    assert.equal((await settings()).contextCompactionMode, "codex");
    const first = await compact(id, "codex", (body) => {
      const history = body.messages.filter((message) => /USER_ALPHA|USER_BETA/.test(text(message)));
      assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "user", "assistant"]);
      assert.deepEqual(history.map(text), ["USER_ALPHA", "ANSWER_USER_ALPHA", "USER_BETA", "ANSWER_USER_BETA"]);
      assert.equal(body.messages.at(-1).role, "user");
      assert.ok(text(body.messages.at(-1)).startsWith(CODEX_PROMPT));
    });
    assert.deepEqual(first.checkpoint.retainedTail.map(text), ["USER_ALPHA", "USER_BETA"]);
    await prompt(id, "USER_GAMMA", "codex", [{ kind: "turn", text: "ANSWER_USER_GAMMA",
      check: (body) => assertProjection(body, ["USER_ALPHA", "USER_BETA"], first.summary, "USER_GAMMA") }]);
    passed.push("absent-default, saved-codex, original roles/order, persisted multi-user tail, unchanged transcript, continuation");

    const beforeRestart = await detail(id);
    await sidecar.stop();
    sidecar = undefined;
    await host.restart(PROTOCOL_VERSION);
    assert.equal((await settings()).contextCompactionMode, "codex");
    assert.deepEqual((await detail(id)).messages, beforeRestart.messages);
    assert.deepEqual((await detail(id)).compaction, beforeRestart.compaction);
    await startSidecar();
    await prompt(id, "USER_DELTA", "codex", [{ kind: "turn", text: "ANSWER_USER_DELTA",
      check: (body) => assertProjection(body, ["USER_ALPHA", "USER_BETA"], first.summary, "USER_DELTA") }]);
    const second = await compact(id, "codex", (body) => assert.equal(occurrences(body.messages, first.summary), 1));
    assert.deepEqual(second.checkpoint.retainedTail.map(text), ["USER_ALPHA", "USER_BETA", "USER_GAMMA", "USER_DELTA"]);
    passed.push("Host/sidecar restart, persisted mode and projection, previous summary exactly once across generations");

    const forkSource = await detail(id);
    const { session: fork } = await host.call("session.fork", {
      sessionId: id, throughMessageId: forkSource.messages.at(-1).id,
    });
    sessionIds.add(fork.id);
    const forkDetail = await detail(fork.id);
    assert.equal(forkDetail.compaction.details.compactionMode, "codex");
    assert.deepEqual(forkDetail.compaction.retainedTail, second.checkpoint.retainedTail);
    await prompt(fork.id, "USER_FORK", "codex", [{ kind: "turn", text: "ANSWER_USER_FORK",
      check: (body) => assertProjection(body, ["USER_ALPHA", "USER_BETA", "USER_GAMMA", "USER_DELTA"], second.summary, "USER_FORK") }]);
    assert.deepEqual((await detail(id)).compaction, second.checkpoint, "fork does not rewrite the source checkpoint");
    passed.push("fork preserves stored Codex mode, multi-user retention and continuation order");

    await host.call("settings.set", { contextCompactionMode: "default" });
    await prompt(id, "USER_EPSILON", "default", [{ kind: "turn", text: "ANSWER_USER_EPSILON",
      check: (body) => assertProjection(body, ["USER_ALPHA", "USER_BETA", "USER_GAMMA", "USER_DELTA"], second.summary, "USER_EPSILON") }]);
    assert.deepEqual((await detail(id)).compaction, second.checkpoint, "mode change must not reinterpret stored Codex checkpoint");
    await compact(id, "default", (body) => {
      const messages = body.messages.filter((message) => message.role !== "system" && message.role !== "developer");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].role, "user");
      assert.ok(text(messages[0]).includes("<conversation>"));
      assert.ok(text(messages[0]).includes("USER_EPSILON"));
      assert.equal(occurrences(body.messages, second.summary), 1);
      assert.ok(!text(messages[0]).includes(CODEX_PROMPT));
    });
    passed.push("idle runtime mode switch, old Codex checkpoint preserved, serialized Default summary");

    await host.call("settings.set", { contextCompactionMode: "codex" });
    const toolSession = await create("Automatic compaction after tool");
    const toolStart = requests.length;
    await prompt(toolSession, "USER_TOOL_ONCE", "codex", [
      { kind: "turn", tool: true, tokens: 80_000, check: async () => {
        // The request already launched with Codex. A concurrent save must only
        // affect the next run, even when this run later needs compaction.
        await host.call("settings.set", { contextCompactionMode: "default" });
      } },
      { kind: "codex", text: "HANDOFF_TOOL_UNIQUE", check: (body) => {
        const callIndex = body.messages.findIndex((message) => message.tool_calls?.some((call) => call.id === "fixture-bash-once"));
        const resultIndex = body.messages.findIndex((message) => message.role === "tool" && message.tool_call_id === "fixture-bash-once");
        assert.ok(callIndex >= 0 && resultIndex > callIndex, "summary preserves complete tool exchange");
        assert.ok(text(body.messages[resultIndex]).includes("COMPACTION_TOOL_RESULT"));
      } },
      { kind: "turn", text: "TOOL_TASK_COMPLETE", check: (body) =>
        assertProjection(body, ["USER_TOOL_ONCE"], "HANDOFF_TOOL_UNIQUE") },
    ]);
    assert.deepEqual(requests.slice(toolStart).map(classify), ["turn", "codex", "turn"]);
    assert.equal(await readFile(join(workspace, "tool-executions.txt"), "utf8"), "executed\n");
    assert.equal(sidecar.hostCalls.filter((call) => call.method === "tools.execute").length, 1);
    const toolDetail = await detail(toolSession);
    assert.equal(toolDetail.compaction.details.compactionMode, "codex");
    assert.ok(toolDetail.messages.some((message) => message.role === "tool" && message.toolName === "Bash"));
    assert.ok(sidecar.events.some((entry) => entry.sessionId === toolSession && entry.event.type === "compaction_end" && entry.event.ok));
    assert.equal((await settings()).contextCompactionMode, "default");
    await prompt(toolSession, "USER_AFTER_PINNED_RUN", "default", [{ kind: "turn", text: "PINNED_RUN_COMPLETE",
      check: (body) => assertProjection(body, ["USER_TOOL_ONCE"], "HANDOFF_TOOL_UNIQUE", "USER_AFTER_PINNED_RUN") }]);
    assert.deepEqual((await detail(toolSession)).compaction, toolDetail.compaction);
    passed.push("automatic in-run compaction, tool executes exactly once, pinned mode during save, next-run Default");
    console.log(JSON.stringify({ passed, requests: requests.length, hostBinary, bundle }));
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGTERM", stopForSignal);
    try { await sidecar?.stop(); } finally {
      try { await host.stop(); } finally {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
        await writeFile(join(directory, "gateway-requests.json"), JSON.stringify(requests, null, 2));
        await writeFile(join(directory, "results.json"), JSON.stringify({ passed, pendingReplies: pendingReplies.length }, null, 2));
      }
    }
  }
}

if (values["fixture-dir"]) await journey(resolve(values["fixture-dir"]));
else await isolatedRun();
