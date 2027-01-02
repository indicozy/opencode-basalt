import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Mode = "ok" | "starting" | "loading" | "not-basalt" | "down";

export interface ModelRow {
  id: string;
  owned_by: string;
  parent?: string;
  status: { value: string };
  asleep: boolean;
  meta: { n_ctx: number };
  context_length?: number;
  architecture: { input_modalities: string[]; output_modalities?: string[] };
  reasoning: { supported_efforts: string[]; default_effort: string | null };
}

export interface Scenario {
  mode: Mode;
  apiKey?: string;
  authStatus?: 401 | 403;
  rows: ModelRow[];
  props: Record<string, unknown>;
  delayMs: number;
  onRequestStart?: (path: string) => void;
  onRequestEnd?: (path: string) => void;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

export interface FakeBasalt {
  url: string;
  requests: RecordedRequest[];
  set(next: Partial<Scenario>): void;
  close(): Promise<void>;
}

const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

const defaults = (): Scenario => ({
  mode: "ok",
  rows: fixture("models-multi").data,
  props: { "qwen-vision": fixture("props-tools") },
  delayMs: 0,
});

export async function startFakeBasalt(initial: Partial<Scenario> = {}): Promise<FakeBasalt> {
  let scenario: Scenario = { ...defaults(), ...initial };
  const requests: RecordedRequest[] = [];

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://fake.invalid");
    const current = scenario;
    const fullPath = url.pathname + url.search;
    requests.push({ method: req.method ?? "GET", path: fullPath, headers: { ...req.headers } });
    current.onRequestStart?.(url.pathname);
    try {
      if (current.mode === "down") {
        req.socket.destroy();
        return;
      }
      if (current.delayMs > 0) await new Promise((done) => setTimeout(done, current.delayMs));
      if (current.mode === "not-basalt") return send(res, 404, { error: "not found" });

      if (url.pathname === "/health") {
        const apiKey = Boolean(current.apiKey);
        if (current.mode === "starting") {
          return send(res, 503, { ...fixture("health-starting"), api_key: apiKey }, { "retry-after": "5" });
        }
        if (current.mode === "loading") {
          return send(res, 503, { service: "basalt", status: "loading", api_key: apiKey }, { "retry-after": "2" });
        }
        return send(res, 200, { ...fixture("health-ok"), api_key: apiKey });
      }

      const authorized = !current.apiKey || req.headers.authorization === `Bearer ${current.apiKey}`;
      const authStatus = current.authStatus ?? 401;
      if (url.pathname === "/v1/models") {
        if (!authorized) return send(res, authStatus, { error: authStatus === 403 ? "forbidden" : "unauthorized" });
        return send(res, 200, { object: "list", data: current.rows });
      }
      if (url.pathname === "/props") {
        if (!authorized) return send(res, authStatus, { error: authStatus === 403 ? "forbidden" : "unauthorized" });
        const body = current.props[url.searchParams.get("model") ?? ""];
        if (body === undefined) return send(res, 404, { error: "unknown model" });
        return send(res, 200, body);
      }
      return send(res, 404, { error: "not found" });
    } finally {
      current.onRequestEnd?.(url.pathname);
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    set(next) {
      scenario = { ...scenario, ...next };
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
