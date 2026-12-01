import {
  type AppSettings,
  defaultCommandShellForPlatform,
  isCommandShellId,
  isContextCompactionMode,
  normalizeBuiltinMode,
  normalizeLargePasteThreshold,
  normalizeNetworkProxy,
  normalizeNetworkPolicy,
  normalizeRadialMenuPreferences,
  normalizeSidebarModulePreferences,
  radialMenuWriteError,
  sidebarModulesWriteError,
  resolveFontScale,
  resolveContextCompactionMode,
  normalizeChatContentMaxWidth,
  validateNetworkPolicy,
  validateNetworkProxy,
  validateSpeechSettings,
} from "@pi-desktop/shared";

type TranscriptDisplayMode = NonNullable<AppSettings["transcriptDisplayMode"]>;

function isTranscriptDisplayModeValue(value: unknown): value is TranscriptDisplayMode {
  return value === "flat" || value === "command-first" || value === "fully-folded";
}

export function normalizeSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    contextCompactionMode: resolveContextCompactionMode(settings.contextCompactionMode),
    sidebarRunningIndicators: settings.sidebarRunningIndicators !== false,
    sidebarRunningBadge: settings.sidebarRunningBadge !== false,
    sidebarRunningRail: settings.sidebarRunningRail === true,
    keepCommandsExpanded: settings.keepCommandsExpanded !== false,
    scheduledTasksEnabled: settings.scheduledTasksEnabled !== false,
    transcriptDisplayMode: isTranscriptDisplayModeValue(settings.transcriptDisplayMode)
      ? settings.transcriptDisplayMode
      : "fully-folded",
    autoCollapseSettledGroups: settings.autoCollapseSettledGroups !== false,
    autoCollapseThinking: settings.autoCollapseThinking !== false,
    sessionContextDefaultOpen: settings.sessionContextDefaultOpen !== false,
    // The default mode stays a builtin; user modes are chosen per session.
    defaultMode: normalizeBuiltinMode((settings as { defaultMode?: unknown }).defaultMode),
    infiniteProviderRetry:
      (settings as { infiniteProviderRetry?: unknown }).infiniteProviderRetry === true,
    jevEnabled: (settings as { jevEnabled?: unknown }).jevEnabled === true,
    codemodeEnabled: (settings as { codemodeEnabled?: unknown }).codemodeEnabled === true,
    defaultCommandShell: isCommandShellId(
      (settings as { defaultCommandShell?: unknown }).defaultCommandShell,
    )
      ? (settings as { defaultCommandShell: AppSettings["defaultCommandShell"] })
          .defaultCommandShell
      : defaultCommandShellForPlatform(window.piDesktop?.platform ?? ""),
    largePasteThreshold: normalizeLargePasteThreshold(
      (settings as { largePasteThreshold?: unknown }).largePasteThreshold,
    ),
    fontScale: resolveFontScale(settings),
    radialMenu: normalizeRadialMenuPreferences(settings.radialMenu),
    sidebarModules: normalizeSidebarModulePreferences(settings.sidebarModules),
    networkProxy: normalizeNetworkProxy(
      (settings as { networkProxy?: unknown }).networkProxy,
    ),
    networkPolicy: normalizeNetworkPolicy(
      (settings as { networkPolicy?: unknown }).networkPolicy,
    ),
  };
}

export function validateSettingsWrite(settings: AppSettings): AppSettings {
  if (
    Object.prototype.hasOwnProperty.call(settings, "contextCompactionMode") &&
    !isContextCompactionMode(settings.contextCompactionMode)
  ) {
    throw Object.assign(new Error("contextCompactionMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    settings.thinkingDisplayMode !== undefined &&
    settings.thinkingDisplayMode !== "detailed" &&
    settings.thinkingDisplayMode !== "compact"
  ) {
    throw Object.assign(new Error("thinkingDisplayMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "showThinking") &&
    typeof settings.showThinking !== "boolean"
  ) {
    throw Object.assign(new Error("showThinking is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "transcriptDisplayMode") &&
    !isTranscriptDisplayModeValue(settings.transcriptDisplayMode)
  ) {
    throw Object.assign(new Error("transcriptDisplayMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "autoCollapseSettledGroups") &&
    typeof settings.autoCollapseSettledGroups !== "boolean"
  ) {
    throw Object.assign(new Error("autoCollapseSettledGroups is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "autoCollapseThinking") &&
    typeof settings.autoCollapseThinking !== "boolean"
  ) {
    throw Object.assign(new Error("autoCollapseThinking is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "sessionContextDefaultOpen") &&
    typeof settings.sessionContextDefaultOpen !== "boolean"
  ) {
    throw Object.assign(new Error("sessionContextDefaultOpen is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const radialMenuProblem = radialMenuWriteError(settings.radialMenu);
  if (radialMenuProblem) {
    throw Object.assign(new Error(radialMenuProblem), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const sidebarModulesProblem = sidebarModulesWriteError(settings.sidebarModules);
  if (sidebarModulesProblem) {
    throw Object.assign(new Error(sidebarModulesProblem), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const value = settings as AppSettings & {
    defaultCommandShell?: unknown;
    largePasteThreshold?: unknown;
    fontScale?: unknown;
    chatContentMaxWidth?: unknown;
    infiniteProviderRetry?: unknown;
    jevEnabled?: unknown;
    codemodeEnabled?: unknown;
    smoothStreaming?: unknown;
    sidebarRunningIndicators?: unknown;
    sidebarRunningBadge?: unknown;
    sidebarRunningRail?: unknown;
    sidebarSessionTime?: unknown;
    updatePreference?: unknown;
    lastNotifiedUpdateVersion?: unknown;
    networkProxy?: unknown;
    networkPolicy?: unknown;
  };
  if (
    Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
    !isCommandShellId(value.defaultCommandShell)
  ) {
    throw Object.assign(new Error("defaultCommandShell is invalid"), {
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "largePasteThreshold") &&
    normalizeLargePasteThreshold(value.largePasteThreshold) !==
      value.largePasteThreshold
  ) {
    throw Object.assign(new Error("largePasteThreshold is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "fontScale") &&
    resolveFontScale({ fontScale: value.fontScale }) !== value.fontScale
  ) {
    throw Object.assign(new Error("fontScale is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "chatContentMaxWidth")) {
    const next = normalizeChatContentMaxWidth(value.chatContentMaxWidth);
    if (next === undefined || next !== value.chatContentMaxWidth) {
      throw Object.assign(new Error("chatContentMaxWidth is invalid"), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "infiniteProviderRetry") &&
    typeof value.infiniteProviderRetry !== "boolean"
  ) {
    throw Object.assign(new Error("infiniteProviderRetry is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(settings, "scheduledTasksEnabled") &&
    typeof settings.scheduledTasksEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("scheduledTasksEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "jevEnabled") &&
    typeof value.jevEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("jevEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "codemodeEnabled") &&
    typeof value.codemodeEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("codemodeEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "smoothStreaming") &&
    typeof value.smoothStreaming !== "boolean"
  ) {
    throw Object.assign(new Error("smoothStreaming is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "inlineVisualizations") &&
    typeof value.inlineVisualizations !== "boolean"
  ) {
    throw Object.assign(new Error("inlineVisualizations is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "startupAnimation")) {
    const startupAnimation = value.startupAnimation;
    if (
      !startupAnimation ||
      typeof startupAnimation !== "object" ||
      Array.isArray(startupAnimation) ||
      Object.entries(startupAnimation).some(
        ([key, field]) =>
          (key !== "enabled" && key !== "skipWhenReady") ||
          typeof field !== "boolean",
      )
    ) {
      throw Object.assign(new Error("startupAnimation is invalid"), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  for (const key of [
    "sidebarRunningIndicators",
    "sidebarRunningBadge",
    "sidebarRunningRail",
    "sidebarSessionTime",
    "macosWindowTranslucency",
    "keepCommandsExpanded",
  ] as const) {
    if (
      Object.prototype.hasOwnProperty.call(value, key) &&
      typeof value[key] !== "boolean"
    ) {
      throw Object.assign(new Error(`${key} is invalid`), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "updatePreference") &&
    value.updatePreference !== "automatic" &&
    value.updatePreference !== "manual"
  ) {
    throw Object.assign(new Error("updatePreference is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "lastNotifiedUpdateVersion") &&
    (typeof value.lastNotifiedUpdateVersion !== "string" ||
      value.lastNotifiedUpdateVersion.trim().length === 0 ||
      value.lastNotifiedUpdateVersion.length > 128)
  ) {
    throw Object.assign(new Error("lastNotifiedUpdateVersion is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkProxy")) {
    const proxy = validateNetworkProxy(value.networkProxy);
    if (!proxy.ok) {
      throw Object.assign(new Error(proxy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkProxy = proxy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkPolicy")) {
    const policy = validateNetworkPolicy(value.networkPolicy);
    if (!policy.ok) {
      throw Object.assign(new Error(policy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkPolicy = policy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "speech")) {
    (value as AppSettings).speech = validateSpeechSettings(
      (value as { speech?: unknown }).speech,
    );
  }
  return settings;
}
