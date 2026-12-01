import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@pi-desktop/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const renderer = await import("../src/lib/api.ts");
const { createProviderCatalogRuntime } = await import("../electron/main/runtime/provider-catalog.ts");
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });

test("settings read-modify-write preserves disabled retry and unrelated preferences", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    for (const stored of [
      {},
      { infiniteProviderRetry: false },
      { infiniteProviderRetry: true },
      { keepCommandsExpanded: false },
    ]) {
      const original = { defaultMode: "agent", theme: "light", ...stored };
      const received = structuredClone(main.normalizeSettings(original));
      const displayed = renderer.normalizeSettings(received);
      const edited = { ...displayed, imageGeneration: { providerId: "images", modelId: "image" } };
      const outgoing = renderer.validateSettingsWrite(edited);
      const persisted = main.validateSettingsWrite(structuredClone(outgoing));
      assert.equal(persisted.infiniteProviderRetry, stored.infiniteProviderRetry === true);
      // Absent means on; an explicit false survives both boundaries.
      assert.equal(
        persisted.keepCommandsExpanded,
        stored.keepCommandsExpanded !== false,
      );
      assert.equal(persisted.theme, "light");
      assert.deepEqual(persisted.imageGeneration, edited.imageGeneration);
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("invalid retry writes stay rejected at both boundaries", () => {
  for (const value of [undefined, null, "yes", 0, {}]) {
    const settings = { infiniteProviderRetry: value };
    assert.throws(() => renderer.validateSettingsWrite(settings), /infiniteProviderRetry is invalid/);
    assert.throws(() => main.validateSettingsWrite(settings), /infiniteProviderRetry is invalid/);
  }
});

test("command folding defaults on and rejects non-boolean writes before IPC", () => {
  const previousWindow = globalThis.window;
  let invoked = 0;
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      invoke: async () => {
        invoked += 1;
        return { ok: true, data: undefined };
      },
    },
  };
  try {
    const base = { defaultMode: "agent", theme: "light", enterToSend: true };
    assert.equal(
      renderer.normalizeSettings(base).keepCommandsExpanded,
      true,
    );
    assert.equal(
      renderer.normalizeSettings({ ...base, keepCommandsExpanded: false })
        .keepCommandsExpanded,
      false,
    );
    assert.equal(
      main.normalizeSettings({ ...base, keepCommandsExpanded: false })
        .keepCommandsExpanded,
      false,
    );
    for (const value of ["yes", 0, null, undefined, {}]) {
      assert.throws(
        () => renderer.validateSettingsWrite({ keepCommandsExpanded: value }),
        /keepCommandsExpanded is invalid/,
      );
      assert.throws(
        () => renderer.api.setSettings({ keepCommandsExpanded: value }),
        /keepCommandsExpanded is invalid/,
      );
    }
    assert.equal(invoked, 0, "invalid writes must not reach the preload bridge");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("transcript display mode defaults to fully folded and validates its three values", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const base = { defaultMode: "agent", theme: "light", enterToSend: true };
    assert.equal(renderer.normalizeSettings(base).transcriptDisplayMode, "fully-folded");
    assert.equal(main.normalizeSettings(base).transcriptDisplayMode, "fully-folded");
    for (const mode of ["flat", "command-first", "fully-folded"]) {
      assert.equal(
        renderer.normalizeSettings({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
      assert.equal(
        main.normalizeSettings({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
      assert.equal(
        renderer.validateSettingsWrite({ ...base, transcriptDisplayMode: mode }).transcriptDisplayMode,
        mode,
      );
    }
    for (const value of ["yes", 0, null, undefined, {}]) {
      assert.throws(
        () => renderer.validateSettingsWrite({ transcriptDisplayMode: value }),
        /transcriptDisplayMode is invalid/,
      );
      assert.throws(
        () => main.validateSettingsWrite({ transcriptDisplayMode: value }),
        /transcriptDisplayMode is invalid/,
      );
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("radial menu preferences normalize per direction and reject unknown actions", () => {
  const previousWindow = globalThis.window;
  globalThis.window = { piDesktop: { platform: "win32" } };
  try {
    const base = { defaultMode: "agent", theme: "light", enterToSend: true };
    assert.deepEqual(renderer.normalizeSettings(base).radialMenu, {});
    assert.deepEqual(main.normalizeSettings(base).radialMenu, {});
    const radialMenu = {
      enabled: true,
      up: "copy-last-answer",
      right: "none",
      down: "scroll-bottom",
      left: "scroll-top",
    };
    assert.deepEqual(
      renderer.normalizeSettings({ ...base, radialMenu }).radialMenu,
      radialMenu,
    );
    assert.deepEqual(
      main.normalizeSettings({ ...base, radialMenu }).radialMenu,
      radialMenu,
    );
    assert.equal(
      renderer.validateSettingsWrite({ ...base, radialMenu }).radialMenu.up,
      "copy-last-answer",
    );
    assert.throws(
      () => renderer.validateSettingsWrite({ radialMenu: { up: "nope" } }),
      /radialMenu\.up is invalid/,
    );
    assert.throws(
      () => main.validateSettingsWrite({ radialMenu: { up: "nope" } }),
      /radialMenu\.up is invalid/,
    );
    assert.throws(
      () => renderer.validateSettingsWrite({ radialMenu: { enabled: "yes" } }),
      /radialMenu\.enabled is invalid/,
    );
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("settings write round-trips command folding through the preload boundary", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
  let stored = {
    defaultMode: "agent",
    theme: "light",
    enterToSend: true,
    onboardingDismissed: false,
  };
  globalThis.window = {
    piDesktop: {
      platform: "win32",
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === IPC.invoke.settingsGet) {
          return { ok: true, data: structuredClone(stored) };
        }
        if (channel === IPC.invoke.settingsSet) {
          stored = { ...stored, ...structuredClone(payload) };
          return { ok: true, data: undefined };
        }
        throw new Error(`Unexpected settings IPC: ${channel}`);
      },
    },
  };
  try {
    const initial = await renderer.api.getSettings();
    assert.equal(initial.keepCommandsExpanded, true);

    await renderer.api.setSettings({ ...initial, keepCommandsExpanded: false });

    const write = calls.find(({ channel }) => channel === IPC.invoke.settingsSet);
    assert.ok(write, "settings write must cross the preload boundary");
    assert.equal(write.payload.keepCommandsExpanded, false);
    assert.equal(stored.keepCommandsExpanded, false);

    const reread = await renderer.api.getSettings();
    assert.equal(reread.keepCommandsExpanded, false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("context compaction round-trips both modes through renderer and Electron boundaries", async () => {
  const previousWindow = globalThis.window;
  const calls = [];
  const legacy = { enabled: false, reserveTokens: 42 };
  let stored = { defaultMode: "agent", theme: "light", enterToSend: true, contextCompaction: legacy };
  globalThis.window = { piDesktop: {
    platform: process.platform,
    async invoke(channel, payload) {
      calls.push(channel);
      if (channel === IPC.invoke.settingsGet) return { ok: true, data: main.normalizeSettings(structuredClone(stored)) };
      if (channel === IPC.invoke.settingsSet) {
        stored = { ...stored, ...main.validateSettingsWrite(structuredClone(payload)) };
        return { ok: true, data: undefined };
      }
      throw new Error(`Unexpected IPC channel: ${channel}`);
    },
  } };
  try {
    assert.equal((await renderer.api.getSettings()).contextCompactionMode, "default");
    for (const mode of ["codex", "default"]) {
      await renderer.api.setSettings({ ...await renderer.api.getSettings(), contextCompactionMode: mode });
      await renderer.api.setSettings({ ...await renderer.api.getSettings(), enterToSend: false });
      const reopened = await renderer.api.getSettings();
      assert.equal(reopened.contextCompactionMode, mode);
      assert.equal(reopened.theme, "light");
      assert.deepEqual(reopened.contextCompaction, legacy);
    }
    const before = calls.length;
    for (const invalid of [undefined, null, "future", "CODEX", true, 0, {}, []]) {
      assert.throws(() => renderer.api.setSettings({ contextCompactionMode: invalid }), /contextCompactionMode is invalid/);
      assert.throws(() => main.validateSettingsWrite({ contextCompactionMode: invalid }), /contextCompactionMode is invalid/);
      assert.equal(renderer.normalizeSettings({ ...stored, contextCompactionMode: invalid }).contextCompactionMode, "default");
      assert.equal(main.normalizeSettings({ ...stored, contextCompactionMode: invalid }).contextCompactionMode, "default");
    }
    assert.equal(calls.length, before, "invalid renderer writes must not reach preload");
    assert(calls.includes(IPC.invoke.settingsSet));
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("context compaction is translated and searchable in Behavior", async () => {
  const { searchSettings } = await import("../src/lib/settings-search.ts");
  const { catalogs, flattenCatalog } = await import("../../../packages/i18n/src/index.ts");
  for (const catalog of Object.values(catalogs)) {
    const copy = flattenCatalog(catalog);
    for (const suffix of ["", "Desc", "Default", "Codex"]) {
      assert.equal(typeof copy[`settings.contextCompactionMode${suffix}`], "string");
      assert(copy[`settings.contextCompactionMode${suffix}`].length > 0);
    }
    for (const query of [copy["settings.contextCompactionMode"], "Codex"]) {
      assert(searchSettings(query, key => copy[key] ?? key).some(hit => hit.tab === "behavior"));
    }
  }
  const english = flattenCatalog(catalogs.en);
  assert(searchSettings("compression", key => english[key] ?? key).some(hit => hit.tab === "behavior"));
});
