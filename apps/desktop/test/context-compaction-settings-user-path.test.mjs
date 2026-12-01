import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { AgentBehaviorSettings } from "../../apps/desktop/src/features/settings/pages/AgentBehaviorSettings";
import { api } from "../../apps/desktop/src/lib/api";
import "../../apps/desktop/src/styles/settings.css";

let stored = { defaultMode: "agent", theme: "light", enterToSend: true, contextCompaction: { enabled: false } };
const writes = [];
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.settingsGet) return { ok: true, data: structuredClone(stored) };
    if (channel === IPC.invoke.settingsSet) {
      writes.push(structuredClone(payload));
      stored = structuredClone(payload);
      return { ok: true, data: undefined };
    }
    return { ok: true, data: null };
  },
};
await i18n.use(initReactI18next).init({
  lng: "en", fallbackLng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});
const rootNode = createRoot(document.getElementById("root"));
function Harness({ initial }) {
  const [settings, setSettings] = React.useState(initial);
  const saveSettings = async (patch) => {
    await api.setSettings({ ...settings, ...patch });
    setSettings(await api.getSettings());
  };
  return React.createElement(AgentBehaviorSettings, { settings, saveSettings });
}
async function reopen() {
  flushSync(() => rootNode.render(null));
  const initial = await api.getSettings();
  flushSync(() => rootNode.render(React.createElement(Harness, { initial })));
}
const frame = () => new Promise(requestAnimationFrame);
async function until(predicate) {
  const deadline = performance.now() + 5000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error("UI did not reach " + predicate.toString() + "; focused: " + document.activeElement?.outerHTML);
    await frame();
  }
}
const trigger = () => document.querySelector('button[aria-label="Context compaction"]');
const option = (label) => [...document.querySelectorAll('[role="option"]')].find(node => node.textContent.trim() === label);
window.compactionFirst = async () => {
  await reopen();
  if (!trigger().textContent.includes("Default (existing)")) throw new Error("missing default selection");
  const help = [...document.querySelectorAll("[aria-label]")].find(node => node.getAttribute("aria-label").includes("handoff summary"));
  if (!help || !help.getAttribute("aria-label").includes("next run") || !help.getAttribute("aria-label").includes("native Pi")) throw new Error("missing scope help");
  flushSync(() => trigger().click());
  await until(() => option("Codex"));
  flushSync(() => option("Codex").click());
  await until(() => trigger().textContent.includes("Codex"));
  await reopen();
  if (!trigger().textContent.includes("Codex")) throw new Error("Codex did not persist after reopen");
  flushSync(() => trigger().click());
  await until(() => document.activeElement === option("Codex"));
  return true;
};
window.compactionAfterArrow = async () => {
  await until(() => document.activeElement === option("Default (existing)"));
  return true;
};
window.compactionFinish = async () => {
  await until(() => trigger().textContent.includes("Default (existing)") && writes.length === 2);
  await reopen();
  return {
    selected: trigger().textContent.trim(),
    modes: writes.map(value => value.contextCompactionMode),
    theme: stored.theme,
    legacy: stored.contextCompaction,
  };
};
`;

test("Behavior compaction selector persists both modes across reopen and supports keyboard selection", {
  timeout: 60_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Isolated Electron UI test requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "compaction-settings-ui-"));
  try {
    await build({
      stdin: { contents: fixtureSource, resolveDir: join(root, "scripts/e2e"), sourcefile: "compaction-settings.jsx", loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><body><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    await win.webContents.executeJavaScript("window.compactionFirst()");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Up" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Up" });
    await win.webContents.executeJavaScript("window.compactionAfterArrow()");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    win.webContents.sendInputEvent({ type: "char", keyCode: "\\r" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    const result = await win.webContents.executeJavaScript("window.compactionFinish()");
    console.log("COMPACTION_SETTINGS_PROBE " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", chunk => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find(item => item.startsWith("COMPACTION_SETTINGS_PROBE "));
    assert(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("COMPACTION_SETTINGS_PROBE ".length)), {
      selected: "Default (existing)", modes: ["codex", "default"], theme: "light", legacy: { enabled: false },
    });
  } finally { await rm(temp, { recursive: true, force: true }); }
});
