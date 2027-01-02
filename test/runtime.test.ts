import { afterEach, describe, expect, it, vi } from "vitest";
import { inventory } from "../src/basalt.ts";
import { createLocalProvider } from "../src/local.ts";
import type { BasaltClient, InventoryOptions } from "../src/types.ts";
import { startFakeBasalt, type FakeBasalt, type ModelRow, type Scenario } from "./fake-basalt.ts";
import { createFakeContext, type FakeContext, type UserConfig } from "./fake-context.ts";

const PACKAGE = "@opencode/ai/providers/openai-compatible";
const INTERVAL = 50;

const opened: FakeBasalt[] = [];
const stops: (() => void)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  for (const fake of opened.splice(0)) await fake.close();
  vi.restoreAllMocks();
});

async function server(initial: Partial<Scenario> = {}): Promise<FakeBasalt> {
  const fake = await startFakeBasalt({ rows: [], props: {}, ...initial });
  opened.push(fake);
  return fake;
}

function row(id: string, extra: Partial<ModelRow> = {}): ModelRow {
  return {
    id,
    owned_by: "basalt",
    status: { value: "loaded" },
    asleep: false,
    meta: { n_ctx: 8192 },
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    reasoning: { supported_efforts: [], default_effort: null },
    ...extra,
  };
}

async function waitFor(check: () => boolean, label: string, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

const settle = (ms: number) => new Promise((done) => setTimeout(done, ms));

const modelRequests = (fake: FakeBasalt) => fake.requests.filter((r) => r.path === "/v1/models").length;

async function start(options: {
  origin?: string;
  workspaceID?: string;
  config?: UserConfig;
  inventory?: (
    client: BasaltClient,
    tools: Map<string, boolean>,
    options?: InventoryOptions,
  ) => ReturnType<typeof inventory>;
  listFails?: boolean;
  interval?: number;
  timeout?: number;
}): Promise<{ ctx: FakeContext; stop: () => void }> {
  const ctx = createFakeContext({ workspaceID: options.workspaceID, config: options.config });
  if (options.listFails) ctx.failList(true);
  const plugin = createLocalProvider({
    id: "test.basalt",
    providerID: "basalt",
    name: "Basalt",
    origin: options.origin ?? "http://127.0.0.1:1",
    inventory: options.inventory ?? inventory,
    interval: options.interval ?? INTERVAL,
    timeout: options.timeout,
  });
  const stop = (await plugin.setup(ctx.context)) as unknown as () => void;
  stops.push(stop);
  return { ctx, stop };
}

describe("publishing", () => {
  it("publishes the models with exactly one reload", async () => {
    const fake = await server({ rows: [row("alpha"), row("beta")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 2, "two models");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha", "beta"]);
    expect(ctx.reloads()).toBe(1);
  });

  it("makes no reload for an identical refresh", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.reloads() === 1, "first reload");
    const before = modelRequests(fake);
    await waitFor(() => modelRequests(fake) >= before + 3, "three more refreshes");
    expect(ctx.reloads()).toBe(1);
  });

  it("keeps the models through an outage, without a reload or console output", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fake.set({ mode: "down" });
    const before = fake.requests.length;
    await waitFor(() => fake.requests.length >= before + 3, "refreshes during outage");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
    expect(ctx.reloads()).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["not-basalt", "starting"] as const)("registers nothing for a %s server", async (mode) => {
    const fake = await server({ mode, rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => fake.requests.length >= 6, "health checks");
    expect(ctx.modelIDs("basalt")).toEqual([]);
    expect(ctx.reloads()).toBe(0);
  });

  it("makes no provider.get before setup returns", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const ctx = createFakeContext();
    const plugin = createLocalProvider({
      id: "test.basalt",
      providerID: "basalt",
      name: "Basalt",
      origin: fake.url,
      inventory,
      interval: INTERVAL,
    });
    const pending = plugin.setup(ctx.context);
    expect(ctx.getCalls()).toBe(0);
    stops.push((await pending) as unknown as () => void);
    await waitFor(() => ctx.getCalls() > 0, "provider.get after setup");
  });

  it("stops all requests and ends the event iterator on cleanup", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx, stop } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    expect(ctx.openSubscriptions()).toBe(1);
    stop();
    expect(ctx.openSubscriptions()).toBe(0);
    const count = fake.requests.length;
    void ctx.setConfig({ provider: { basalt: { settings: { baseURL: `${fake.url}/v1` } } } });
    await settle(INTERVAL * 4);
    expect(fake.requests.length).toBe(count);
  });
});

describe("provider record and addresses", () => {
  it("writes the Basalt record with its settings", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    expect(ctx.provider("basalt")).toMatchObject({
      name: "Basalt",
      activation: "enabled",
      package: PACKAGE,
      settings: { baseURL: `${fake.url}/v1`, provider: "basalt", apiKey: "" },
    });
  });

  it("sends nothing to the default address in a workspace, but a configured baseURL works", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url, workspaceID: "ws-1" });
    await settle(INTERVAL * 4);
    expect(fake.requests.length).toBe(0);
    expect(ctx.reloads()).toBe(0);

    const configured = await server({ rows: [row("gamma")] });
    await ctx.setConfig({ provider: { basalt: { settings: { baseURL: `${configured.url}/v1` } } } });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "configured model");
    expect(ctx.modelIDs("basalt")).toEqual(["gamma"]);
    expect(fake.requests.length).toBe(0);
  });

  it("uses a baseURL override instead of the default origin", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const other = await server({ rows: [row("beta")] });
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { settings: { baseURL: `${other.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    expect(ctx.modelIDs("basalt")).toEqual(["beta"]);
    expect(fake.requests.length).toBe(0);
  });

  it("sends the apiKey override as a bearer token", async () => {
    const fake = await server({ rows: [row("alpha")], apiKey: "secret" });
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { settings: { apiKey: "secret" } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    const models = fake.requests.find((r) => r.path === "/v1/models");
    expect(models?.headers.authorization).toBe("Bearer secret");
  });

  it("registers nothing when the server needs a key and none is set", async () => {
    const fake = await server({ rows: [row("alpha")], apiKey: "secret" });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => fake.requests.length >= 3, "health checks");
    expect(ctx.modelIDs("basalt")).toEqual([]);
    expect(ctx.reloads()).toBe(0);
  });

  it("keeps the key out of console output when the server rejects it", async () => {
    const fake = await server({ rows: [row("alpha")], apiKey: "the-right-key" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { settings: { apiKey: "not-the-right-key" } } } },
    });
    await waitFor(() => fake.requests.length >= 3, "auth failures");
    expect(ctx.modelIDs("basalt")).toEqual([]);
    expect(ctx.reloads()).toBe(0);
    const output = [...log.mock.calls, ...error.mock.calls, ...warn.mock.calls].flat().join(" ");
    expect(output).not.toContain("not-the-right-key");
    expect(output).not.toContain("the-right-key");
  });

  it("returns to the default address when the override is removed", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const other = await server({ rows: [row("beta")] });
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { settings: { baseURL: `${other.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").join() === "beta", "override models");
    await ctx.setConfig({});
    await waitFor(() => ctx.modelIDs("basalt").join() === "alpha", "default models");
    expect(ctx.provider("basalt")?.settings.baseURL).toBe(`${fake.url}/v1`);
  });

  it("drops the old models at once when the address changes, even if the new server is down", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const down = await server({ mode: "down" });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    await ctx.setConfig({ provider: { basalt: { settings: { baseURL: `${down.url}/v1` } } } });
    await waitFor(() => ctx.modelIDs("basalt").length === 0, "old models dropped");
    expect(ctx.reloads()).toBe(2);
  });

  it("never publishes the old address after a config change during a slow refresh", async () => {
    const old = await server({ rows: [row("old-model")], delayMs: 300 });
    const fresh = await server({ rows: [row("new-model")] });
    const { ctx } = await start({ origin: old.url });
    await waitFor(() => old.requests.length > 0, "slow refresh started");
    await ctx.setConfig({ provider: { basalt: { settings: { baseURL: `${fresh.url}/v1` } } } }, { applyAfterMs: 100 });
    await waitFor(() => ctx.modelIDs("basalt").join() === "new-model", "new models");
    expect(ctx.history.some((snapshot) => snapshot.basalt?.includes("old-model"))).toBe(false);
  });

  it("still publishes the first refresh when another provider changes meanwhile", async () => {
    const fake = await server({ rows: [row("alpha")], delayMs: 150 });
    const { ctx } = await start({ origin: fake.url, interval: 60_000 });
    await waitFor(() => fake.requests.length > 0, "first refresh started");
    await ctx.context.provider.reload();
    await waitFor(() => ctx.modelIDs("basalt").join() === "alpha", "models without waiting for the next poll", 1500);
  });

  it("accepts loading health status when the model list is available", async () => {
    const fake = await server({ mode: "loading", rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model while loading");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
  });

  it("preserves previously listed models and tool cache when the model list is incomplete", async () => {
    const fake = await server({
      rows: [row("alpha"), row("beta")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: false } } },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.model("basalt", "alpha")?.capabilities.tools === false, "initial models and tools");
    const before = modelRequests(fake);
    fake.set({ rows: [row("alpha"), null as unknown as ModelRow] });
    await waitFor(() => modelRequests(fake) >= before + 2, "incomplete refreshes");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha", "beta"]);
    expect(ctx.model("basalt", "alpha")?.capabilities.tools).toBe(false);
    expect(fake.requests.filter((r) => r.path === "/props?model=alpha").length).toBe(1);
    expect(ctx.reloads()).toBe(1);
  });

  it("removes models and invalidates cached tools on an empty complete list", async () => {
    const fake = await server({
      rows: [row("alpha")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: false } } },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.model("basalt", "alpha")?.capabilities.tools === false, "tools off");
    fake.set({ rows: [] });
    await waitFor(() => ctx.modelIDs("basalt").length === 0, "models cleared on empty complete list");
    fake.set({
      rows: [row("alpha")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: true } } },
    });
    await waitFor(() => ctx.model("basalt", "alpha")?.capabilities.tools === true, "tools re-probed after return");
    expect(fake.requests.filter((r) => r.path === "/props?model=alpha").length).toBe(2);
  });

  it.each([401, 403] as const)("suspends publication on HTTP %i", async (authStatus) => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "initial model");
    fake.set({ apiKey: "secret", authStatus });
    await waitFor(() => ctx.modelIDs("basalt").length === 0, `models withdrawn on ${authStatus}`);
    expect(ctx.reloads()).toBe(2);
  });

  it("drops the old models when credentials change to an invalid key", async () => {
    const fake = await server({ rows: [row("alpha")], apiKey: "good" });
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { settings: { apiKey: "good" } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "initial model");
    await ctx.setConfig({ provider: { basalt: { settings: { apiKey: "wrong" } } } });
    await waitFor(() => ctx.modelIDs("basalt").length === 0, "models dropped on bad credentials");
    expect(ctx.reloads()).toBe(2);
  });

  it("recovers event listening after an event iterator exception", async () => {
    const first = await server({ rows: [row("alpha")] });
    const second = await server({ rows: [row("beta")] });
    const { ctx, stop } = await start({ origin: first.url, interval: 60_000 });
    await waitFor(() => ctx.modelIDs("basalt").join() === "alpha", "initial model");
    ctx.failNextEvent(new Error("stream reset"));
    await settle(100);
    await ctx.setConfig({ provider: { basalt: { settings: { baseURL: `${second.url}/v1` } } } });
    await waitFor(() => ctx.modelIDs("basalt").join() === "beta", "updated model after stream reset");
    stop();
    expect(ctx.openSubscriptions()).toBe(0);
  });

  it("never runs two refreshes at once", async () => {
    const fake = await server({ rows: [row("alpha")], delayMs: 30 });
    let active = 0;
    let peak = 0;
    let calls = 0;
    const counted = async (client: BasaltClient, tools: Map<string, boolean>, options?: InventoryOptions) => {
      calls++;
      active++;
      peak = Math.max(peak, active);
      try {
        return await inventory(client, tools, options);
      } finally {
        active--;
      }
    };
    const { ctx } = await start({ origin: fake.url, inventory: counted });
    const same: UserConfig = { provider: { basalt: { settings: { baseURL: `${fake.url}/v1` } } } };
    for (let i = 0; i < 5; i++) void ctx.setConfig(same);
    await waitFor(() => calls >= 8, "several refreshes");
    expect(peak).toBe(1);
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
  });
});

describe("several servers", () => {
  it("gives basalt-a and basalt-b their models and the package, keeps their settings, and skips ollama", async () => {
    const base = await server({ rows: [row("base")] });
    const a = await server({ rows: [row("a-model")] });
    const b = await server({ rows: [row("b-model")] });
    const ollama = await server({ rows: [row("llama")] });
    const { ctx } = await start({
      origin: base.url,
      config: {
        provider: {
          "basalt-a": { settings: { baseURL: `${a.url}/v1`, note: "a" } },
          "basalt-b": { settings: { baseURL: `${b.url}/v1`, note: "b" } },
          ollama: { settings: { baseURL: `${ollama.url}/v1` } },
        },
      },
    });
    await waitFor(() => ctx.modelIDs("basalt-a").length === 1 && ctx.modelIDs("basalt-b").length === 1, "both");
    expect(ctx.modelIDs("basalt-a")).toEqual(["a-model"]);
    expect(ctx.modelIDs("basalt-b")).toEqual(["b-model"]);
    expect(ctx.provider("basalt-a")).toMatchObject({ package: PACKAGE, settings: { baseURL: `${a.url}/v1`, note: "a" } });
    expect(ctx.provider("basalt-b")).toMatchObject({ package: PACKAGE, settings: { baseURL: `${b.url}/v1`, note: "b" } });
    expect(ollama.requests.length).toBe(0);
  });

  it("keeps a user-written model limit through reloads", async () => {
    const fake = await server({ rows: [row("alpha", { context_length: 8192 })] });
    const { ctx } = await start({
      origin: fake.url,
      config: { provider: { basalt: { models: { alpha: { limit: { context: 4096 } } } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    fake.set({ rows: [row("alpha", { context_length: 8192 }), row("beta")] });
    await waitFor(() => ctx.modelIDs("basalt").length === 2, "reloaded models");
    expect(ctx.model("basalt", "alpha")?.limit.context).toBe(4096);
    expect(ctx.model("basalt", "beta")?.limit.context).toBeGreaterThan(0);
  });

  it("drops a deleted basalt-a's models and keeps basalt's", async () => {
    const base = await server({ rows: [row("base")] });
    const a = await server({ rows: [row("a-model")] });
    const { ctx } = await start({
      origin: base.url,
      config: { provider: { "basalt-a": { settings: { baseURL: `${a.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt-a").length === 1, "basalt-a");
    await ctx.setConfig({ provider: {} });
    await waitFor(() => ctx.modelIDs("basalt-a").length === 0, "basalt-a dropped");
    expect(ctx.modelIDs("basalt")).toEqual(["base"]);
  });

  it("keeps basalt working when provider.list() fails", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url, listFails: true });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
    expect(ctx.listCalls()).toBeGreaterThan(0);
  });

  it("keeps the other servers when one has a malformed apiKey", async () => {
    const base = await server({ rows: [row("base")] });
    const a = await server({ rows: [row("a-model")] });
    const b = await server({ rows: [row("b-model")] });
    const { ctx } = await start({
      origin: base.url,
      config: {
        provider: {
          "basalt-a": { settings: { baseURL: `${a.url}/v1` } },
          "basalt-b": { settings: { baseURL: `${b.url}/v1`, apiKey: "bad key\n" } },
        },
      },
    });
    await waitFor(() => ctx.modelIDs("basalt-a").length === 1 && ctx.modelIDs("basalt").length === 1, "valid servers");
    expect(ctx.modelIDs("basalt")).toEqual(["base"]);
    expect(ctx.modelIDs("basalt-a")).toEqual(["a-model"]);
    expect(ctx.modelIDs("basalt-b")).toEqual([]);
    expect(b.requests).toEqual([]);
  });

  it("keeps the other servers when one of them is dead", async () => {
    const base = await server({ rows: [row("base")] });
    const dead = await server({ mode: "down", rows: [row("dead")] });
    const alive = await server({ rows: [row("alive")] });
    const { ctx } = await start({
      origin: base.url,
      config: {
        provider: {
          "basalt-a": { settings: { baseURL: `${dead.url}/v1` } },
          "basalt-b": { settings: { baseURL: `${alive.url}/v1` } },
        },
      },
    });
    await waitFor(() => ctx.modelIDs("basalt-b").length === 1 && ctx.modelIDs("basalt").length === 1, "live servers");
    expect(ctx.modelIDs("basalt-a")).toEqual([]);
    expect(ctx.modelIDs("basalt-b")).toEqual(["alive"]);
    expect(ctx.modelIDs("basalt")).toEqual(["base"]);
  });
});

describe("tool support", () => {
  it("turns tools off for a model whose chat template does not support them", async () => {
    const fake = await server({
      rows: [row("alpha"), row("beta")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: false } } },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 2, "models");
    expect(ctx.model("basalt", "alpha")?.capabilities.tools).toBe(false);
    expect(ctx.model("basalt", "beta")?.capabilities.tools).toBe(true);
  });

  it("ignores /props with a missing or mismatched model_alias and accepts a matching parent alias", async () => {
    const fake = await server({
      rows: [row("alpha"), row("beta"), row("adapter", { parent: "base" })],
      props: {
        alpha: { model_alias: "other", chat_template_caps: { supports_tool_calls: false } },
        beta: { chat_template_caps: { supports_tool_calls: false } },
        adapter: { model_alias: "base", chat_template_caps: { supports_tool_calls: false } },
      },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 3, "models");
    expect(ctx.model("basalt", "alpha")?.capabilities.tools).toBe(true);
    expect(ctx.model("basalt", "beta")?.capabilities.tools).toBe(true);
    expect(ctx.model("basalt", "adapter")?.capabilities.tools).toBe(false);
  });

  it("asks /props only for loaded models", async () => {
    const fake = await server({
      rows: [row("alpha", { status: { value: "unloaded" } }), row("beta", { status: { value: "loading" } })],
      props: {},
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 2, "models");
    expect(fake.requests.some((r) => r.path.startsWith("/props"))).toBe(false);
  });

  it("leaves tools on when /props fails", async () => {
    const fake = await server({ rows: [row("alpha")], props: {} });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    expect(fake.requests.some((r) => r.path.startsWith("/props"))).toBe(true);
    expect(ctx.model("basalt", "alpha")?.capabilities.tools).toBe(true);
  });

  it("asks /props once per model over three refreshes", async () => {
    const fake = await server({
      rows: [row("alpha")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: true } } },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    await waitFor(() => modelRequests(fake) >= 3, "three refreshes");
    const probes = fake.requests.filter((r) => r.path === "/props?model=alpha");
    expect(probes.length).toBe(1);
  });

  it("makes no repeated /props requests for a stable 5-model catalog", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    const props = Object.fromEntries(
      ids.map((id) => [id, { model_alias: id, chat_template_caps: { supports_tool_calls: true } }]),
    );
    const fake = await server({ rows: ids.map((id) => row(id)), props });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 5, "five models");
    const before = modelRequests(fake);
    await waitFor(() => modelRequests(fake) >= before + 3, "three additional refreshes");
    const probes = fake.requests.filter((r) => r.path.startsWith("/props?model="));
    expect(probes.length).toBe(5);
  });
});

describe("tool answers and failed rows", () => {
  it("asks /props again for a model after it was unloaded and loaded", async () => {
    const fake = await server({
      rows: [row("alpha")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: false } } },
    });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.model("basalt", "alpha")?.capabilities.tools === false, "tools off");
    const before = modelRequests(fake);
    fake.set({ rows: [row("alpha", { status: { value: "unloaded" } })] });
    await waitFor(() => modelRequests(fake) >= before + 2, "refreshes while unloaded");
    fake.set({
      rows: [row("alpha")],
      props: { alpha: { model_alias: "alpha", chat_template_caps: { supports_tool_calls: true } } },
    });
    const probes = () => fake.requests.filter((r) => r.path === "/props?model=alpha").length;
    await waitFor(() => probes() === 2, "second /props after the load");
    await waitFor(() => ctx.model("basalt", "alpha")?.capabilities.tools === true, "tools on after reload");
  });

  it("leaves out a failed model that no slot has listed", async () => {
    const fake = await server({ rows: [row("alpha"), row("bad", { status: { value: "failed" } })] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "alpha");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
  });

  it("keeps a model that failed after this slot listed it", async () => {
    const fake = await server({ rows: [row("alpha"), row("bad", { status: { value: "loading" } })] });
    const { ctx } = await start({ origin: fake.url });
    await waitFor(() => ctx.modelIDs("basalt").length === 2, "both");
    fake.set({ rows: [row("alpha"), row("bad", { status: { value: "failed" } })] });
    const before = modelRequests(fake);
    await waitFor(() => modelRequests(fake) >= before + 2, "refreshes");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha", "bad"]);
  });
});

describe("hung OpenCode calls", () => {
  it("skips refresh without falling back to default when provider.get fails with an unexpected error", async () => {
    const fallback = await server({ rows: [row("fallback")] });
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({
      origin: fallback.url,
      config: { provider: { basalt: { settings: { baseURL: `${fake.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    ctx.failGetNext(new Error("IPC transport error"));
    const before = modelRequests(fake);
    await waitFor(() => modelRequests(fake) >= before + 3, "later refreshes");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
    expect(fallback.requests).toEqual([]);
  });

  it("caps concurrent discovery across multiple servers at 4", async () => {
    let active = 0;
    let peak = 0;
    const hooks = {
      delayMs: 60,
      onRequestStart: (path: string) => {
        if (path !== "/health") return;
        active++;
        peak = Math.max(peak, active);
      },
      onRequestEnd: (path: string) => {
        if (path !== "/health") return;
        active--;
      },
    };
    const servers = await Promise.all(
      Array.from({ length: 6 }, (_, i) => server({ ...hooks, rows: [row(`m${i}`)] })),
    );
    const providerConfig = Object.fromEntries(
      servers.map((srv, i) => [`basalt-${i}`, { settings: { baseURL: `${srv.url}/v1` } }]),
    );
    const { ctx } = await start({
      origin: "http://127.0.0.1:1",
      workspaceID: "ws-cap",
      interval: 60_000,
      config: { provider: providerConfig },
    });
    await waitFor(
      () => servers.every((_, i) => ctx.modelIDs(`basalt-${i}`).length === 1),
      "all six servers discovered",
    );
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThanOrEqual(2);
  });

  it("keeps the configured server when provider.get hangs", async () => {
    const fallback = await server({ rows: [row("fallback")] });
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({
      origin: fallback.url,
      timeout: 50,
      config: { provider: { basalt: { settings: { baseURL: `${fake.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
    ctx.hangNext("get");
    const before = modelRequests(fake);
    await waitFor(() => modelRequests(fake) >= before + 3, "later refreshes");
    expect(ctx.modelIDs("basalt")).toEqual(["alpha"]);
    expect(fallback.requests).toEqual([]);
  });

  it("gives up on a hung provider.get and publishes on the next refresh", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url, timeout: 50 });
    ctx.hangNext("get");
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
  });

  it("gives up on a hung provider.list and publishes", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url, timeout: 50 });
    ctx.hangNext("list");
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model");
  });

  it("gives up on a hung provider.reload and publishes on the next tick", async () => {
    const fake = await server({ rows: [row("alpha")] });
    const { ctx } = await start({ origin: fake.url, timeout: 50 });
    ctx.hangNext("reload");
    await waitFor(() => ctx.modelIDs("basalt").length === 1, "model after the hung reload");
    expect(ctx.reloads()).toBe(1);
  });
});

describe("model names", () => {
  it("names a model that two servers list with its provider, and drops the name when the copy goes", async () => {
    const base = await server({ rows: [row("alpha"), row("beta")] });
    const other = await server({ rows: [row("beta")] });
    const { ctx } = await start({
      origin: base.url,
      config: { provider: { "basalt-b": { settings: { baseURL: `${other.url}/v1` } } } },
    });
    await waitFor(() => ctx.modelIDs("basalt-b").length === 1, "other server");
    expect(ctx.model("basalt", "alpha")?.name).toBe("alpha");
    expect(ctx.model("basalt", "beta")?.name).toBe("beta (basalt)");

    const before = ctx.reloads();
    other.set({ rows: [row("alpha")] });
    await waitFor(() => ctx.model("basalt", "alpha")?.name === "alpha (basalt)", "collision named");
    expect(ctx.model("basalt", "alpha")?.modelID).toBe("alpha");
    expect(ctx.model("basalt-b", "alpha")?.name).toBe("alpha (basalt-b)");
    expect(ctx.model("basalt", "beta")?.name).toBe("beta");
    expect(ctx.reloads()).toBe(before + 1);

    other.set({ rows: [row("gamma")] });
    await waitFor(() => ctx.model("basalt", "alpha")?.name === "alpha", "name dropped");
    expect(ctx.reloads()).toBe(before + 2);
  });
});
