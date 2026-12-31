import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discover, inventory, model, NAME, ORIGIN, PROVIDER_ID } from "../src/basalt.ts";
import { createClient } from "../src/local.ts";
import type { BasaltRow } from "../src/types.ts";
import { startFakeBasalt, type FakeBasalt } from "./fake-basalt.ts";

const health = { service: "basalt", status: "ok", model: "other", max_context: 4096, api_key: false };

const map = (row: Partial<BasaltRow> & { id: string }, extra: { health?: Record<string, unknown>; toolCalls?: boolean } = {}) =>
  model(row as BasaltRow, { health: extra.health ?? health, toolCalls: extra.toolCalls });

const clientFor = (url: string, apiKey?: string) => ({
  apiKey,
  getJson: async (path: string): Promise<unknown> => {
    const headers: Record<string, string> = apiKey && path !== "/health" ? { authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch(url + path, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
});

describe("constants", () => {
  it("fixes the origin, provider id and name", () => {
    expect(ORIGIN).toBe("http://127.0.0.1:8080");
    expect(PROVIDER_ID).toBe("basalt");
    expect(NAME).toBe("Basalt");
  });
});

describe("model context", () => {
  it("prefers context_length", () => {
    const m = map({ id: "a", context_length: 8192, meta: { n_ctx: 4096 } }, { health: { model: "a", max_context: 2048 } });
    expect(m.context).toBe(8192);
  });

  it("falls back to meta.n_ctx", () => {
    const m = map({ id: "a", meta: { n_ctx: 4096 } }, { health: { model: "a", max_context: 2048 } });
    expect(m.context).toBe(4096);
  });

  it("falls back to health max_context only for the health model", () => {
    const row = { id: "a", meta: { n_ctx: 0 } };
    expect(map(row, { health: { model: "a", max_context: 2048 } }).context).toBe(2048);
    expect(map(row, { health: { model: "b", max_context: 2048 } }).context).toBe(32768);
  });

  it("uses 32768 when no source is known", () => {
    expect(map({ id: "a", meta: { n_ctx: 0 } }).context).toBe(32768);
  });

  it("ignores values that are not safe integers of at least 1024", () => {
    expect(map({ id: "a", context_length: 4096.5, meta: { n_ctx: 8192 } }).context).toBe(8192);
    expect(map({ id: "a", context_length: 512, meta: { n_ctx: 2048 } }).context).toBe(2048);
    expect(map({ id: "a", context_length: 1e300 }).context).toBe(32768);
    expect(map({ id: "a", context_length: 1024 }).context).toBe(1024);
  });
});

describe("model output", () => {
  it.each([
    [8192, 4096],
    [65536, 32000],
    [196608, 32000],
    [262144, 32000],
  ])("context %i gives output %i", (context, output) => {
    expect(map({ id: "a", context_length: context }).output).toBe(output);
  });
});

describe("model capabilities", () => {
  it("maps vision from image input", () => {
    expect(map({ id: "a", architecture: { input_modalities: ["text", "image"] } }).vision).toBe(true);
    expect(map({ id: "a", architecture: { input_modalities: ["text"] } }).vision).toBe(false);
  });

  it("sets tools true by default and false when toolCalls is false", () => {
    expect(map({ id: "a" }).tools).toBe(true);
    expect(map({ id: "a" }, { toolCalls: false }).tools).toBe(false);
  });

  it("sets name to the id and never sets family", () => {
    const m = map({ id: "qwen-vision" });
    expect(m.name).toBe("qwen-vision");
    expect(m.id).toBe("qwen-vision");
    expect(m).not.toHaveProperty("family");
  });
});

describe("model variants", () => {
  it("lists efforts lowest first as reasoning settings", () => {
    const m = map({ id: "a", reasoning: { supported_efforts: ["max", "high", "medium", "low", "none"] } });
    expect(m.variants).toEqual([
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ]);
  });

  it("lists each effort name once", () => {
    const m = map({ id: "a", reasoning: { supported_efforts: ["low", "low", "high"] } });
    expect(m.variants?.map((variant) => variant.id)).toEqual(["low", "high"]);
  });

  it("has no variants for empty efforts", () => {
    expect(map({ id: "a", reasoning: { supported_efforts: [] } }).variants).toBeUndefined();
  });

  it("never throws on malformed fields", () => {
    const m = map({
      id: "a",
      meta: null,
      context_length: "big",
      architecture: 5,
      reasoning: { supported_efforts: "max" },
    } as unknown as Partial<BasaltRow> & { id: string });
    expect(m).toMatchObject({ id: "a", context: 32768, vision: false, tools: true });
    expect(m.variants).toBeUndefined();
  });
});

describe("discover", () => {
  let fake: FakeBasalt;

  beforeEach(async () => {
    fake = await startFakeBasalt();
  });

  afterEach(async () => {
    await fake.close();
  });

  it("returns health and rows sorted by id", async () => {
    fake.set({ rows: [{ id: "zeta" }, { id: "alpha" }, { id: "mid" }] as any });
    const found = await discover(clientFor(fake.url));
    expect(found.health).toMatchObject({ service: "basalt", status: "ok" });
    expect(found.rows.map((r) => r.id)).toEqual(["alpha", "mid", "zeta"]);
  });

  it("drops ids with # and rows that are not objects or have no string id", async () => {
    fake.set({ rows: [null, 5, { id: 7 }, { id: "" }, { id: "a#b" }, { id: "ok" }] as any });
    const found = await discover(clientFor(fake.url));
    expect(found.rows.map((r) => r.id)).toEqual(["ok"]);
  });

  it("keeps at most 200 rows", async () => {
    fake.set({ rows: Array.from({ length: 250 }, (_, i) => ({ id: `m${String(i).padStart(3, "0")}` })) as any });
    const found = await discover(clientFor(fake.url));
    expect(found.rows.length).toBe(200);
    expect(found.rows[199].id).toBe("m199");
  });

  it("drops ids with control characters or over 200 characters, and duplicate ids", async () => {
    fake.set({
      rows: [{ id: "a\u0007b" }, { id: "x".repeat(201) }, { id: "y".repeat(200) }, { id: "dup" }, { id: "dup" }] as any,
    });
    const found = await discover(clientFor(fake.url));
    expect(found.rows.map((r) => r.id)).toEqual(["dup", "y".repeat(200)]);
  });

  it("throws while the server is starting", async () => {
    fake.set({ mode: "starting" });
    await expect(discover(clientFor(fake.url))).rejects.toThrow();
  });

  it("throws when the server is not Basalt", async () => {
    fake.set({ mode: "not-basalt" });
    await expect(discover(clientFor(fake.url))).rejects.toThrow();
  });

  it("throws when a key is required and none is configured", async () => {
    fake.set({ apiKey: "secret" });
    await expect(discover(clientFor(fake.url))).rejects.toThrow();
  });

  it("succeeds with the key", async () => {
    fake.set({ apiKey: "secret" });
    const found = await discover(clientFor(fake.url, "secret"));
    expect(found.rows.length).toBeGreaterThan(0);
  });
});

describe("failed rows", () => {
  let fake: FakeBasalt;

  beforeEach(async () => {
    fake = await startFakeBasalt();
    fake.set({
      rows: [
        { id: "ok", status: { value: "loaded" } },
        { id: "bad", status: { value: "failed" } },
      ] as any,
    });
  });

  afterEach(async () => {
    await fake.close();
  });

  it("leaves out a failed model that no slot lists", async () => {
    const models = await inventory(createClient(fake.url, undefined), new Map());
    expect(models.map((m) => m.id)).toEqual(["ok"]);
  });

  it("keeps a failed model that this slot already lists", async () => {
    const models = await inventory(createClient(fake.url, undefined), new Map(), new Set(["bad"]));
    expect(models.map((m) => m.id)).toEqual(["bad", "ok"]);
  });
});

describe("Agnes 3.1 Flash", () => {
  // The answer of a Basalt 0.12.0 server that runs Agnes on two GPUs.
  const { data } = JSON.parse(readFileSync(new URL("./fixtures/models-agnes.json", import.meta.url), "utf8")) as { data: BasaltRow[] };

  it("lists it with its context, tools and thinking levels", () => {
    expect(map(data[0], { toolCalls: true })).toEqual({
      id: "Agnes 3.1 Flash",
      name: "Agnes 3.1 Flash",
      tools: true,
      vision: false,
      context: 524288,
      output: 32000,
      variants: ["none", "low", "high", "xhigh"].map((effort) => ({ id: effort, settings: { reasoningEffort: effort } })),
    });
  });
});
