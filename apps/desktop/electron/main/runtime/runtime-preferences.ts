import { resolveContextCompactionMode, type AppSettings, type Mode } from "@pi-desktop/shared";

type RuntimeSettings = {
  [Key in keyof Pick<AppSettings,
    "contextCompactionMode" | "infiniteProviderRetry" |
    "backgroundJobContinuationEnabled" | "computerUse" | "codemodeEnabled"
  >]?: unknown;
};

/** Capture Host preferences once per launch; active runs keep their existing policy. */
export function runtimePreferences(settings: RuntimeSettings, mode: Mode) {
  const computerUse = settings.computerUse;
  return {
    contextCompactionMode: resolveContextCompactionMode(settings.contextCompactionMode),
    infiniteProviderRetry: settings.infiniteProviderRetry === true,
    backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled === true && mode === "agent",
    // A disabled feature is absent from the prompt (ADR 0342 §13).
    ...(mode === "agent" && computerUse && typeof computerUse === "object" &&
        "enabled" in computerUse && computerUse.enabled === true
      ? { computerUseEnabled: true }
      : {}),
    // Codemode is opt-in and Agent-only (ADR codemode-sandbox-boundary).
    ...(mode === "agent" && settings.codemodeEnabled === true
      ? { codemodeEnabled: true }
      : {}),
  };
}
