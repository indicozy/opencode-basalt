import { readFileSync } from "node:fs";
import { BasaltError, type BasaltHealth, type BasaltModel, type BasaltModelProps } from "basalt-typescript-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discover, inventory, model, NAME, ORIGIN, PROVIDER_ID } from "../src/basalt.ts";
import { createClient } from "../src/local.ts";
import { startFakeBasalt, type FakeBasalt } from "./fake-basalt.ts";

const baseHealth: BasaltHealth = {
  status: "ok",
  httpStatus: 200,
  service: "basalt",
  apiKey: false,
  model: "other",
  maxContext: 4096,
  images: false,
  loaded: true,
  loading: false,
  percent: null,
  progress: null,
  message: null,
  contextLimited: false,
  swap: null,
  startup: null,
  loadedModels: null,
  queueLimits: null,
  paused: false,
};

function makeModel(overrides: Partial<BasaltModel> & { id: string }): BasaltModel {
  return {
    state: "loaded",
    stateRaw: "loaded",
    stateError: null,
    asleep: false,
    contextLength: null,
    contextSource: null,
    contextConflicts: [],
    inputModalities: ["text"],
    outputModalities: ["text"],
    capabilities: {
      tools: null,
      parallelTools: null,
      vision: false,
      video: null,
      reasoningEffort: null,
      systemRole: null,
      preserveReasoning: null,
    },
    reasoning: null,
    source: null,
    ownedBy: "basalt",
    created: null,
    parent: null,
    kv: null,
    card: null,
    elasticKvCeiling: null,
    parkedMib: null,
    running: null,
    queued: null,
    props: null,
    ...overrides,
  };
}

function makeProps(overrides: Partial<BasaltModelProps> = {}): BasaltModelProps {
  return {
    modelAlias: null,
    contextLength: null,
    defaultParams: null,
    totalSlots: null,
    templateCaps: {
      tools: null,
      parallelTools: null,
      reasoningEffort: null,
      systemRole: null,
      preserveReasoning: null,
      reasoningEffortLevels: null,
      reasoningEffortRejected: null,
    },
    modalities: { vision: null, video: null },
    modelsAutoload: null,
    isSleeping: null,
    buildInfo: null,
    basalt: null,
    ...overrides,
  };
}

const map = (
  row: Partial<BasaltModel> & { id: string },
  extra: { health?: Partial<BasaltHealth>; toolCalls?: boolean } = {},
) => model(makeModel(row), { health: { ...baseHealth, ...extra.health }, toolCalls: extra.toolCalls });

describe("constants", () => {
  it("fixes the origin, provider id and name", () => {
    expect(ORIGIN).toBe("http://127.0.0.1:8080");
    expect(PROVIDER_ID).toBe("basalt");
    expect(NAME).toBe("Basalt");
  });
});

describe("model context", () => {
  it("prefers context_length", () => {
    const m = map(
      {
        id: "a",
        contextLength: 8192,
        contextSource: "context_length",
        contextConflicts: [{ source: "meta", tokens: 4096 }],
      },
      { health: { model: "a", maxContext: 2048 } },
    );
    expect(m.context).toBe(8192);
  });

  it("falls back to meta.n_ctx", () => {
    const m = map(
      {
        id: "a",
        contextLength: 4096,
        contextSource: "meta",
      },
      { health: { model: "a", maxContext: 2048 } },
    );
    expect(m.context).toBe(4096);
  });

  it("falls back to health max_context only for the health model", () => {
    expect(map({ id: "a" }, { health: { model: "a", maxContext: 2048 } }).context).toBe(2048);
    expect(map({ id: "a" }, { health: { model: "b", maxContext: 2048 } }).context).toBe(32768);
  });

  it("uses 32768 when no source is known", () => {
    expect(map({ id: "a" }).context).toBe(32768);
  });

  it("ignores values that are not safe integers of at least 1024", () => {
    expect(
      map({
        id: "a",
        contextLength: 4096.5,
        contextSource: "context_length",
        contextConflicts: [{ source: "meta", tokens: 8192 }],
      }).context,
    ).toBe(8192);
    expect(
      map({
        id: "a",
        contextLength: 512,
        contextSource: "context_length",
        contextConflicts: [{ source: "meta", tokens: 2048 }],
      }).context,
    ).toBe(2048);
    expect(map({ id: "a", contextLength: 1e300, contextSource: "context_length" }).context).toBe(32768);
    expect(map({ id: "a", contextLength: 1024, contextSource: "context_length" }).context).toBe(1024);
  });
});

describe("model output", () => {
  it.each([
    [8192, 4096],
    [65536, 32000],
    [196608, 32000],
    [262144, 32000],
  ])("context %i gives output %i", (context, output) => {
    expect(map({ id: "a", contextLength: context, contextSource: "context_length" }).output).toBe(output);
  });
});

describe("model capabilities", () => {
  it("maps vision from image input or capabilities", () => {
    expect(
      map({
        id: "a",
        inputModalities: ["text", "image"],
        capabilities: {
          tools: null,
          parallelTools: null,
          vision: true,
          video: null,
          reasoningEffort: null,
          systemRole: null,
          preserveReasoning: null,
        },
      }).vision,
    ).toBe(true);
    expect(map({ id: "a", inputModalities: ["text"] }).vision).toBe(false);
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
    const m = map({
      id: "a",
      reasoning: { supportedEfforts: ["max", "high", "medium", "low", "none"], defaultEffort: null },
    });
    expect(m.variants).toEqual([
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "medium", settings: { reasoningEffort: "medium" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ]);
  });

  it("lists each effort name once", () => {
    const m = map({ id: "a", reasoning: { supportedEfforts: ["low", "low", "high"], defaultEffort: null } });
    expect(m.variants?.map((variant) => variant.id)).toEqual(["low", "high"]);
  });

  it("has no variants for empty efforts", () => {
    expect(map({ id: "a", reasoning: { supportedEfforts: [], defaultEffort: null } }).variants).toBeUndefined();
  });

  it("handles unknown and null optional fields safely", () => {
    const m = map({
      id: "a",
      contextLength: null,
      contextSource: null,
      inputModalities: null,
      reasoning: null,
    });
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
    const found = await discover(createClient(fake.url, undefined));
    expect(found.health).toMatchObject({ service: "basalt", status: "ok" });
    expect(found.rows.map((r) => r.id)).toEqual(["alpha", "mid", "zeta"]);
    expect(found.complete).toBe(false);
    expect(found.issues.length).toBeGreaterThan(0);
  });

  it("drops ids with # and rows that are not objects or have no string id", async () => {
    fake.set({ rows: [null, 5, { id: 7 }, { id: "" }, { id: "a#b" }, { id: "ok" }] as any });
    const found = await discover(createClient(fake.url, undefined));
    expect(found.rows.map((r) => r.id)).toEqual(["ok"]);
    expect(found.complete).toBe(false);
  });

  it("keeps at most 200 rows", async () => {
    fake.set({ rows: Array.from({ length: 250 }, (_, i) => ({ id: `m${String(i).padStart(3, "0")}` })) as any });
    const found = await discover(createClient(fake.url, undefined));
    expect(found.rows.length).toBe(200);
    expect(found.rows[199].id).toBe("m199");
  });

  it("drops ids with control characters or over 200 characters, and duplicate ids", async () => {
    fake.set({
      rows: [{ id: "a\u0007b" }, { id: "x".repeat(201) }, { id: "y".repeat(200) }, { id: "dup" }, { id: "dup" }] as any,
    });
    const found = await discover(createClient(fake.url, undefined));
    expect(found.rows.map((r) => r.id)).toEqual(["dup", "y".repeat(200)]);
  });

  it("throws while the server is starting", async () => {
    fake.set({ mode: "starting" });
    await expect(discover(createClient(fake.url, undefined))).rejects.toThrow("Basalt is starting");
  });

  it("accepts loading health status when models are available", async () => {
    fake.set({ mode: "loading", rows: [{ id: "alpha" }] as any });
    const found = await discover(createClient(fake.url, undefined));
    expect(found.health.status).toBe("loading");
    expect(found.rows.map((r) => r.id)).toEqual(["alpha"]);
  });

  it("throws when the server is not Basalt", async () => {
    fake.set({ mode: "not-basalt" });
    await expect(discover(createClient(fake.url, undefined))).rejects.toThrow();
  });

  it("throws unauthorized when a key is required and none is configured", async () => {
    fake.set({ apiKey: "secret" });
    await expect(discover(createClient(fake.url, undefined))).rejects.toMatchObject({
      name: BasaltError.name,
      kind: "unauthorized",
    });
  });

  it("succeeds with the key", async () => {
    fake.set({ apiKey: "secret" });
    const found = await discover(createClient(fake.url, "secret"), { hasApiKey: true });
    expect(found.rows.length).toBeGreaterThan(0);
  });
});

describe("props concurrency", () => {
  it("invalidates cached tools for absent models only when the list is complete", async () => {
    const propsStub = async (options?: { model?: string }) =>
      makeProps({
        modelAlias: options?.model ?? null,
        templateCaps: {
          tools: false,
          parallelTools: null,
          reasoningEffort: null,
          systemRole: null,
          preserveReasoning: null,
          reasoningEffortLevels: null,
          reasoningEffortRejected: null,
        },
      });
    const tools = new Map<string, boolean>([["alpha", false]]);

    await inventory(
      {
        health: async () => baseHealth,
        listModels: async () => ({
          models: [],
          complete: false,
          issues: [{ source: "models", code: "invalidRow", index: 0 }],
          observedAt: new Date().toISOString(),
        }),
        props: propsStub,
      },
      tools,
    );
    expect(tools.has("alpha")).toBe(true);

    await inventory(
      {
        health: async () => baseHealth,
        listModels: async () => ({
          models: [],
          complete: true,
          issues: [],
          observedAt: new Date().toISOString(),
        }),
        props: propsStub,
      },
      tools,
    );
    expect(tools.has("alpha")).toBe(false);
  });

  it("caps global concurrent /props requests at 4", async () => {
    let active = 0;
    let peak = 0;
    const rows = Array.from({ length: 6 }, (_, i) => makeModel({ id: `m${i}`, state: "loaded" }));
    const stubClient = {
      health: async () => baseHealth,
      listModels: async () => ({
        models: rows,
        complete: true,
        issues: [],
        observedAt: new Date().toISOString(),
      }),
      props: async (options?: { model?: string }) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((done) => setTimeout(done, 30));
        active--;
        return makeProps({
          modelAlias: options?.model ?? null,
          templateCaps: {
            tools: false,
            parallelTools: null,
            reasoningEffort: null,
            systemRole: null,
            preserveReasoning: null,
            reasoningEffortLevels: null,
            reasoningEffortRejected: null,
          },
        });
      },
    };
    const tools = new Map<string, boolean>();
    const result = await inventory(stubClient, tools);
    expect(result).toHaveLength(6);
    expect(result.every((entry) => entry.tools === false)).toBe(true);
    expect(peak).toBe(4);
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
    const models = await inventory(createClient(fake.url, undefined), new Map(), {
      previous: [{ id: "bad" }],
    });
    expect(models.map((m) => m.id)).toEqual(["bad", "ok"]);
  });
});

describe("Agnes 3.1 Flash", () => {
  it("lists it with its context, tools and thinking levels", async () => {
    const { data } = JSON.parse(readFileSync(new URL("./fixtures/models-agnes.json", import.meta.url), "utf8"));
    const fake = await startFakeBasalt({ rows: data });
    try {
      const models = await inventory(createClient(fake.url, undefined), new Map());
      expect(models).toEqual([
        {
          id: "Agnes 3.1 Flash",
          name: "Agnes 3.1 Flash",
          tools: true,
          vision: false,
          context: 524288,
          output: 32000,
          variants: ["none", "low", "high", "xhigh"].map((effort) => ({ id: effort, settings: { reasoningEffort: effort } })),
        },
      ]);
    } finally {
      await fake.close();
    }
  });
});
