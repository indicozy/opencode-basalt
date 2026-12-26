import { describe, expect, it } from "vitest";
import plugin from "../src/index.ts";

describe("plugin entry", () => {
  it("exports the basalt provider plugin id", () => {
    expect(plugin.id).toBe("opencode-basalt.provider.basalt");
  });
});
