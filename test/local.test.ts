import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BasaltError } from "basalt-typescript-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN } from "../src/basalt.ts";
import { configured, createClient, requestTimeout } from "../src/local.ts";
import { startFakeBasalt, type FakeBasalt } from "./fake-basalt.ts";

let fake: FakeBasalt;

beforeEach(async () => {
  fake = await startFakeBasalt();
});

afterEach(async () => {
  await fake.close();
});

describe("client", () => {
  it("fails a request that takes longer than 1 s", async () => {
    fake.set({ delayMs: 5000 });
    const client = createClient(fake.url, undefined);
    const started = Date.now();
    await expect(client.health()).rejects.toThrow(BasaltError);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("sends the key to /v1/models and not to /health", async () => {
    fake.set({ apiKey: "secret" });
    const client = createClient(fake.url, "secret");
    await client.health();
    await client.listModels();
    const health = fake.requests.find((r) => r.path === "/health");
    const models = fake.requests.find((r) => r.path === "/v1/models");
    expect(health?.headers.authorization).toBeUndefined();
    expect(models?.headers.authorization).toBe("Bearer secret");
  });

  it("sends no auth header without a key", async () => {
    await createClient(fake.url, undefined).listModels();
    expect(fake.requests.at(-1)?.headers.authorization).toBeUndefined();
  });

  it("treats a redirect as a failure", async () => {
    const server: Server = createServer((_req, res) => {
      res.writeHead(302, { location: "/health" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await expect(createClient(`http://127.0.0.1:${port}`, undefined).health()).rejects.toThrow(BasaltError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("request timeout", () => {
  it.each(["http://localhost:8080", "http://127.0.0.1:8080", "http://127.9.8.7:8080", "http://[::1]:8080"])(
    "gives %s 1 s",
    (root) => {
      expect(requestTimeout(root)).toBe(1000);
    },
  );

  it.each(["http://192.168.1.20:8080", "https://basalt.example.net", "http://127.0.0.1.example.net:8080"])(
    "gives %s 5 s",
    (root) => {
      expect(requestTimeout(root)).toBe(5000);
    },
  );
});

describe("configured", () => {
  it("uses the default origin with no settings", () => {
    expect(configured(undefined, ORIGIN)).toEqual({
      baseURL: "http://127.0.0.1:8080/v1",
      root: "http://127.0.0.1:8080",
      apiKey: undefined,
    });
  });

  it("gives the root without /v1 and drops a URL that has no /v1", () => {
    const suffixed = configured({ baseURL: "http://127.0.0.1:8081/v1/" }, ORIGIN);
    expect(suffixed?.root).toBe("http://127.0.0.1:8081");
    expect(suffixed?.baseURL).toBe("http://127.0.0.1:8081/v1");
    expect(configured({ baseURL: "http://127.0.0.1:8081" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8081/" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8081/api" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8081/myv1" }, ORIGIN)).toBeUndefined();
  });

  it("reads the key and treats an empty key as none", () => {
    expect(configured({ apiKey: "k" }, ORIGIN)?.apiKey).toBe("k");
    expect(configured({ apiKey: "" }, ORIGIN)?.apiKey).toBeUndefined();
  });

  it("rejects a bad URL and non-http schemes", () => {
    expect(configured({ baseURL: "not a url" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "ftp://127.0.0.1/v1" }, ORIGIN)).toBeUndefined();
  });

  it("rejects URLs with userinfo, query, fragments, spaces, or backslashes", () => {
    expect(configured({ baseURL: "http://user:pass@127.0.0.1:8080/v1" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8080/v1?foo=bar" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8080/v1#section" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: " http://127.0.0.1:8080/v1" }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8080/v1 " }, ORIGIN)).toBeUndefined();
    expect(configured({ baseURL: "http://127.0.0.1:8080\\v1" }, ORIGIN)).toBeUndefined();
  });
});
