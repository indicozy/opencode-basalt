import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeBasalt, type FakeBasalt } from "./fake-basalt.ts";
import { readFileSync } from "node:fs";

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

let fake: FakeBasalt;

beforeEach(async () => {
  fake = await startFakeBasalt();
});

afterEach(async () => {
  await fake.close();
});

describe("fake basalt health", () => {
  it("answers 200 with the ok body and no key needed", async () => {
    const res = await fetch(`${fake.url}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "ok", service: "basalt", api_key: false, loaded: true });
  });

  it("answers 503 with the starting body", async () => {
    fake.set({ mode: "starting" });
    const res = await fetch(`${fake.url}/health`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "starting", service: "basalt" });
  });

  it("reports api_key true when a key is configured", async () => {
    fake.set({ apiKey: "secret" });
    const body = await (await fetch(`${fake.url}/health`)).json();
    expect(body.api_key).toBe(true);
  });
});

describe("fake basalt auth", () => {
  beforeEach(() => fake.set({ apiKey: "secret" }));

  it("returns 401 on /v1/models and /props without the key", async () => {
    expect((await fetch(`${fake.url}/v1/models`)).status).toBe(401);
    expect((await fetch(`${fake.url}/props?model=qwen-vision`)).status).toBe(401);
  });

  it("returns 200 with the bearer key and records headers", async () => {
    await fetch(`${fake.url}/v1/models`);
    const models = await fetch(`${fake.url}/v1/models`, { headers: { authorization: "Bearer secret" } });
    expect(models.status).toBe(200);
    const props = await fetch(`${fake.url}/props?model=qwen-vision`, {
      headers: { authorization: "Bearer secret" },
    });
    expect(props.status).toBe(200);
    expect(fake.requests.map((r) => r.headers.authorization)).toEqual([undefined, "Bearer secret", "Bearer secret"]);
    expect(fake.requests.at(-1)?.path).toBe("/props?model=qwen-vision");
  });
});

describe("fake basalt inventory", () => {
  it("serves the three-row multi fixture", async () => {
    const body = await (await fetch(`${fake.url}/v1/models`)).json();
    expect(body.data).toHaveLength(3);
    expect(body.data[0]).toMatchObject({
      id: "qwen-vision",
      status: { value: "loaded" },
      architecture: { input_modalities: ["text", "image"] },
      reasoning: { supported_efforts: ["max", "high", "medium", "low", "none"] },
    });
    expect(body.data[1].context_length).toBe(8192);
    expect(body.data[2].meta.n_ctx).toBe(0);
    expect(body.data[2]).not.toHaveProperty("context_length");
  });

  it("serves the single fixture after set()", async () => {
    fake.set({ rows: fixture("models-single").data });
    const body = await (await fetch(`${fake.url}/v1/models`)).json();
    expect(body.data.map((r: { id: string }) => r.id)).toEqual(["qwen-vision"]);
  });

  it("answers props for tools and no-tools models by query", async () => {
    fake.set({ props: { a: fixture("props-tools"), b: fixture("props-notools") } });
    const a = await (await fetch(`${fake.url}/props?model=a`)).json();
    const b = await (await fetch(`${fake.url}/props?model=b`)).json();
    expect(a.chat_template_caps.supports_tool_calls).toBe(true);
    expect(b.chat_template_caps.supports_tool_calls).toBe(false);
    expect((await fetch(`${fake.url}/props?model=missing`)).status).toBe(404);
  });
});

describe("fake basalt modes", () => {
  it("answers 404 in not-basalt mode", async () => {
    fake.set({ mode: "not-basalt" });
    expect((await fetch(`${fake.url}/health`)).status).toBe(404);
  });

  it("drops the connection in down mode", async () => {
    fake.set({ mode: "down" });
    await expect(fetch(`${fake.url}/health`)).rejects.toThrow();
  });
});
