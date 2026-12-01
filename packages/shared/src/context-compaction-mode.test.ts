import { describe, expect, it } from "vitest";
import { isContextCompactionMode, resolveContextCompactionMode } from "./index.js";

describe("context compaction mode", () => {
  it.each(["default", "codex"] as const)("accepts and preserves %s", (mode) => {
    expect(isContextCompactionMode(mode)).toBe(true);
    expect(resolveContextCompactionMode(mode)).toBe(mode);
  });

  it.each([undefined, null, "", "future", "CODEX", true, 1, {}, ["codex"]])(
    "rejects unknown writes and resolves unknown reads to default: %j",
    (value) => {
      expect(isContextCompactionMode(value)).toBe(false);
      expect(resolveContextCompactionMode(value)).toBe("default");
    },
  );
});
