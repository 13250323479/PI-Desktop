import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createInteractionSlice } = await import("../src/stores/slices/interaction-slice.ts");
const { api } = await import("../src/lib/api.ts");

function harness(t, running = false) {
  const plan = { id: "p", sessionId: "s", kind: "plan", version: 1, status: "pending" };
  let state = {
    activeSessionId: "s", sessions: [{ id: "s", mode: "plan", modelId: "old", permissionMode: "ask" }],
    pendingPlans: { s: plan }, planCheckpoints: { s: plan },
    planningStates: { s: "awaiting_approval" }, runningSessions: { s: running }, sessionMeta: {},
  };
  const runtime = {
    sessionConfigurationFlushes: new Map(), pendingSessionConfigurations: new Map(),
    sessionModeSelections: new Map(), mergeSessionConfiguration: (a, b) => ({ ...a, ...b }),
  };
  const configure = t.mock.method(api, "configureSession", async (id, config) => ({ session: { ...state.sessions[0], ...config } }));
  const slice = createSessionSlice({
    get: () => state,
    set: update => { state = { ...state, ...update(state) }; },
    runtime, sessionIsPinned: () => false, sessionIsArchived: () => false,
    flushPendingSessionConfiguration: async () => {},
  });
  const interactions = createInteractionSlice({
    get: () => ({ ...state, handlePlansChanged() {} }),
    runtime, interactionRuntime: { planResolutionRequests: new Map() },
  });
  const decide = (action = "approve") => interactions.resolvePlan({
    sessionId: "s", proposalId: "p", version: 1, action, targetPermissionMode: "ask",
  });
  return { get: () => state, slice, runtime, configure, plan, decide };
}

test("pending plan accepts the next model without resolving its approval", async t => {
  const h = harness(t);
  await h.slice.configureActiveSession({ mode: "plan", modelId: "chosen", thinkingLevel: "high" });
  assert.equal(h.configure.mock.callCount(), 1);
  assert.equal(h.get().sessions[0].modelId, "chosen");
  assert.equal(h.get().planningStates.s, "awaiting_approval");
  assert.equal(h.get().pendingPlans.s, h.plan);
  assert.equal(h.get().planCheckpoints.s, h.plan);
});

test("pending plan still blocks mode and permission changes", async t => {
  const h = harness(t);
  for (const config of [{ mode: "agent" }, { mode: "plan", permissionMode: "auto" }]) {
    await h.slice.configureActiveSession({ thinkingLevel: "high", ...config });
  }
  assert.equal(h.configure.mock.callCount(), 0);
  assert.equal(h.get().sessions[0].mode, "plan");
});

test("a finishing SubmitPlan stages the model until its terminal event", async t => {
  const h = harness(t, true);
  await h.slice.configureActiveSession({ mode: "plan", modelId: "chosen", thinkingLevel: "high" });
  assert.equal(h.configure.mock.callCount(), 0);
  assert.equal(h.runtime.pendingSessionConfigurations.get("s").modelId, "chosen");
  assert.equal(h.get().pendingPlans.s, h.plan);
});

test("approval waits for an in-flight model write", async t => {
  const h = harness(t);
  const write = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.mock.method(api, "configureSession", async (id, config) => {
    started.resolve();
    await write.promise;
    return { session: { ...h.get().sessions[0], ...config } };
  });
  const resolve = t.mock.method(api, "resolvePlan", async () => {
    assert.equal(h.get().sessions[0].modelId, "chosen");
    return { state: "inactive", proposal: { ...h.plan, status: "approved" } };
  });
  const configuring = h.slice.configureActiveSession({ mode: "plan", modelId: "chosen", thinkingLevel: "high" });
  await started.promise;
  const approving = h.decide();
  assert.equal(resolve.mock.callCount(), 0);
  write.resolve();
  await configuring;
  await approving;
  assert.equal(resolve.mock.callCount(), 1);
});

test("a failed model save blocks approval without consuming the proposal", async t => {
  const h = harness(t);
  const save = Promise.withResolvers();
  h.configure.mock.mockImplementation(() => save.promise);
  const resolve = t.mock.method(api, "resolvePlan", async () => ({ ok: false }));
  const configuring = h.slice.configureActiveSession({ mode: "plan", modelId: "next" });
  const approving = h.decide();
  save.reject(new Error("save failed"));
  await Promise.all([assert.rejects(configuring, /save failed/), assert.rejects(approving, /save failed/)]);
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal(h.get().pendingPlans.s, h.plan);
  assert.equal(h.get().sessions[0].modelId, "old");
});

test("a deferred selection blocks stale execution but not rejection", async t => {
  const h = harness(t, true);
  const resolve = t.mock.method(api, "resolvePlan", async () => ({ ok: false }));
  await h.slice.configureActiveSession({ mode: "plan", modelId: "next" });
  await assert.rejects(h.decide());
  assert.equal(resolve.mock.callCount(), 0);
  await h.decide("reject");
  assert.equal(resolve.mock.callCount(), 1);
});

test("a replaced proposal cannot be approved by a late save", async t => {
  const h = harness(t);
  const resolve = t.mock.method(api, "resolvePlan", async () => ({ ok: false }));
  const configuring = h.slice.configureActiveSession({ mode: "plan", modelId: "next" });
  const approving = h.decide();
  h.get().pendingPlans.s = { ...h.plan, version: 2 };
  await configuring;
  await assert.rejects(approving);
  assert.equal(resolve.mock.callCount(), 0);
});

test("legacy Goal and remote sessions keep the pending model gate", async t => {
  const h = harness(t);
  h.plan.kind = "goal";
  await h.slice.configureActiveSession({ mode: "plan", modelId: "next" });
  h.plan.kind = "plan";
  h.get().sessions[0].source = "remote";
  await h.slice.configureActiveSession({ mode: "plan", modelId: "next" });
  assert.equal(h.configure.mock.callCount(), 0);
});
