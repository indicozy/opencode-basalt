import type { Plugin } from "@opencode/plugin";
import {
  createBasaltClient,
  createDiscoveryCoordinator,
  isBasaltError,
  stripTrailingV1,
  type BasaltClient,
  type BasaltServerDiscoveryResult,
} from "basalt-typescript-sdk";
import type { InventoryOptions, LocalModel, Target } from "./types.ts";

const INTERVAL_MS = 30_000;
const CALL_MS = 10_000;
const PACKAGE = "@opencode/ai/providers/openai-compatible";

// A remote server gets more time: a VPN, a tunnel or a busy model can take over a second.
export function requestTimeout(root: string): number {
  const host = new URL(root).hostname;
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  return loopback ? 1000 : 5000;
}

class CallTimeout extends Error {}

const isAuthErrorKind = (kind: string | undefined): boolean => kind === "unauthorized" || kind === "forbidden";

function isMissingProviderError(error: unknown): boolean {
  if (error instanceof CallTimeout) return false;
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if (record.status === 404 || record.code === "NOT_FOUND" || record.name === "NotFoundError") return true;
  }
  return error instanceof Error && /\b(?:not found|unknown provider)\b/i.test(error.message);
}

// Gives up on an OpenCode call that never settles, so one hung call cannot stop every later refresh.
function bounded<T>(call: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallTimeout()), ms);
    timer.unref();
  });
  return Promise.race([call, limit]).finally(() => clearTimeout(timer));
}

// The key goes to every path except /health, which needs none.
export function createClient(
  root: string,
  apiKey: string | undefined,
  timeoutMs: number = requestTimeout(root),
): BasaltClient {
  return createBasaltClient({
    apiUrl: root,
    apiAuth: apiKey ? { type: "bearer", token: apiKey } : { type: "none" },
    timeoutMs,
  });
}

// Returns undefined for a URL that cannot be used; the caller then registers nothing.
export function configured(
  settings: unknown,
  defaultOrigin: string | undefined,
): { baseURL: string; root: string; apiKey: string | undefined } | undefined {
  const record = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {};
  const raw = typeof record.baseURL === "string" ? record.baseURL : defaultOrigin && `${defaultOrigin}/v1`;
  if (!raw) return undefined;
  const apiKey = typeof record.apiKey === "string" && record.apiKey !== "" ? record.apiKey : undefined;
  let root: string;
  try {
    root = stripTrailingV1(raw);
    const url = new URL(raw);
    // Without /v1 OpenCode posts to paths Basalt does not serve, so such a URL is not used.
    if (url.pathname.replace(/\/+$/, "").split("/").at(-1) !== "v1") return undefined;
  } catch {
    return undefined;
  }
  return { baseURL: `${root}/v1`, root, apiKey };
}

interface Slot {
  key: string;
  models: LocalModel[];
  tools: Map<string, boolean>;
}

// Slots with models, sorted by provider id. A model id in two or more of them is named "<model> (<provider>)".
function listed(slots: Map<string, Slot>): [string, LocalModel[]][] {
  const live = [...slots].filter(([, slot]) => slot.models.length > 0);
  const owners = new Map<string, number>();
  for (const [, slot] of live) for (const model of slot.models) owners.set(model.id, (owners.get(model.id) ?? 0) + 1);
  return live
    .map(([id, slot]): [string, LocalModel[]] => [
      id,
      slot.models.map((model) => ((owners.get(model.id) ?? 0) > 1 ? { ...model, name: `${model.id} (${id})` } : model)),
    ])
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * The public-API counterpart of OpenCode's own createLocalProviderPlugin. It manages `providerID` at its default origin,
 * plus every configured provider named `<providerID>-*` that has a baseURL.
 */
export function createLocalProvider(input: {
  id: string;
  providerID: string;
  name: string;
  origin: string;
  inventory: (client: BasaltClient, tools: Map<string, boolean>, options?: InventoryOptions) => Promise<LocalModel[]>;
  interval?: number;
  timeout?: number;
  discoveryTimeoutMs?: number;
}): Plugin.Plugin {
  return {
    id: input.id,
    async setup(ctx: Plugin.Context) {
      // 127.0.0.1 means nothing in a remote workspace; a configured baseURL still works there.
      const origin = ctx.location.workspaceID === undefined ? input.origin : undefined;
      const limit = input.timeout ?? CALL_MS;
      const coordinator = createDiscoveryCoordinator({ maxServers: 4 });
      const slots = new Map<string, Slot>();
      let published = "[]";
      let stopped = false;
      let running = false;
      let queued: "check" | "poll" | undefined;
      let abort = new AbortController();

      // Replayed by OpenCode on every reload, before the user's config is laid over the result.
      await ctx.provider.transform((providers) => {
        for (const [id, models] of listed(slots)) {
          const own = id === input.providerID;
          if (own) for (const model of providers.get(id)?.models.values() ?? []) providers.models.remove(id, model.id);
          providers.update(id, (provider) => {
            provider.package = PACKAGE;
            if (!own) return;
            provider.name = input.name;
            provider.activation = "enabled";
            // Always the default address: writing the user's here would keep it alive after they remove it.
            provider.settings = { ...(origin && { baseURL: `${origin}/v1` }), provider: id, apiKey: "" };
            provider.integrationID = undefined;
          });
          for (const spec of models) {
            providers.models.update(id, spec.id, (model) => {
              model.modelID = spec.id as typeof model.modelID;
              model.name = spec.name || spec.id;
              model.capabilities = {
                tools: spec.tools ?? false,
                input: ["text", ...(spec.vision ? ["image"] : [])],
                output: ["text"],
              };
              if (spec.context) model.limit.context = spec.context;
              if (spec.output) model.limit.output = spec.output;
              model.variants = (spec.variants ?? []) as unknown as typeof model.variants;
            });
          }
        }
      });

      const findTargets = async () => {
        const [own, listed] = await Promise.all([
          bounded(ctx.provider.get({ providerID: input.providerID }), limit).then(
            (result) => result.data.settings,
            (error) => {
              // Only treat an explicitly missing provider as unconfigured; skip refresh on timeouts and other errors.
              if (isMissingProviderError(error)) return undefined;
              throw error;
            },
          ),
          bounded(ctx.provider.list(), limit).then(
            (result) => result.data,
            () => undefined,
          ),
        ]);
        const targets: Target[] = [];
        const seen = new Set<string>();
        const add = (providerID: string, settings: unknown, fallback?: string) => {
          if (seen.has(providerID)) return;
          const found = configured(settings, fallback);
          if (!found) return;
          seen.add(providerID);
          targets.push({ providerID, ...found });
        };
        add(input.providerID, own, origin);
        for (const provider of listed ?? [])
          if (provider.id.startsWith(`${input.providerID}-`)) add(provider.id, provider.settings);
        return { targets, complete: listed !== undefined };
      };

      const refresh = async (mode: "check" | "poll", signal: AbortSignal) => {
        const { targets, complete } = await findTargets();
        if (signal.aborted) return;
        const wanted = new Set(targets.map((target) => target.providerID));
        for (const id of slots.keys())
          if (!wanted.has(id) && (complete || id === input.providerID)) slots.delete(id);
        const pending: { target: Target; slot: Slot; client: BasaltClient }[] = [];
        for (const target of targets) {
          const key = JSON.stringify([target.baseURL, target.apiKey]);
          let slot = slots.get(target.providerID);
          if (slot?.key === key && mode === "check") continue;
          if (slot?.key !== key) slots.set(target.providerID, (slot = { key, models: [], tools: new Map() }));
          let client: BasaltClient;
          try {
            client = createClient(target.root, target.apiKey, input.discoveryTimeoutMs);
          } catch {
            slot.models = [];
            slot.tools.clear();
            continue;
          }
          pending.push({ target, slot, client });
        }
        if (pending.length > 0) {
          const discovered = await coordinator.discover(
            pending.map((entry) => ({ serverId: entry.target.providerID, client: entry.client })),
            { props: "none", signal },
          );
          if (signal.aborted) return;
          const byServer = new Map<string, BasaltServerDiscoveryResult>(
            discovered.map((result) => [result.serverId, result]),
          );
          await Promise.all(
            pending.map(async (entry) => {
              const result = byServer.get(entry.target.providerID);
              if (!result || !result.ok || !result.snapshot) {
                if (isAuthErrorKind(result?.error?.kind)) {
                  entry.slot.models = [];
                  entry.slot.tools.clear();
                }
                // Otherwise keep the last good list through a transient outage.
                return;
              }
              try {
                const models = await input.inventory(entry.client, entry.slot.tools, {
                  hasApiKey: Boolean(entry.target.apiKey),
                  previous: entry.slot.models,
                  signal,
                  snapshot: result.snapshot,
                });
                if (!signal.aborted) entry.slot.models = models;
              } catch (error) {
                if (isBasaltError(error) && isAuthErrorKind(error.kind)) {
                  entry.slot.models = [];
                  entry.slot.tools.clear();
                }
                // Otherwise keep the last good list through an outage.
              }
            }),
          );
        }
        // A queued run first drops addresses that changed meanwhile, then publishes what was found here.
        if (signal.aborted || queued) return;
        const next = JSON.stringify(listed(slots));
        if (next === published) return;
        await bounded(ctx.provider.reload(), limit);
        published = next;
      };

      const run = async (first: "check" | "poll") => {
        if (running || stopped) return;
        running = true;
        let mode: "check" | "poll" | undefined = first;
        while (mode && !stopped) {
          queued = undefined;
          abort = new AbortController();
          await refresh(mode, abort.signal).catch(() => {});
          mode = queued;
        }
        running = false;
      };

      // OpenCode announces config.updated before the new config reaches the providers, so provider.updated is watched
      // too. That one only looks for changed addresses, because our own reload causes it as well.
      let events = ctx.event.subscribe({ types: ["config.updated", "provider.updated"] })[Symbol.asyncIterator]();
      let retryDelayMs = 50;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelRetry: (() => void) | undefined;
      const waitRetry = (delayMs: number) =>
        new Promise<void>((resolve) => {
          const finish = () => {
            if (retryTimer !== undefined) {
              clearTimeout(retryTimer);
              retryTimer = undefined;
            }
            cancelRetry = undefined;
            resolve();
          };
          cancelRetry = finish;
          retryTimer = setTimeout(finish, delayMs);
          retryTimer.unref();
        });
      const resubscribe = async () => {
        void Promise.resolve(events.return?.()).catch(() => {});
        while (!stopped) {
          const delayMs = retryDelayMs;
          retryDelayMs = Math.min(retryDelayMs * 2, 5000);
          await waitRetry(delayMs);
          if (stopped) return;
          try {
            events = ctx.event.subscribe({ types: ["config.updated", "provider.updated"] })[Symbol.asyncIterator]();
            return;
          } catch {
            // Keep retrying until cleanup.
          }
        }
      };
      const listen = async () => {
        while (!stopped) {
          let event: IteratorResult<{ type: string }>;
          try {
            event = await events.next();
          } catch {
            await resubscribe();
            continue;
          }
          if (event.done) {
            await resubscribe();
            continue;
          }
          retryDelayMs = 50;
          const mode = event.value.type === "config.updated" ? "poll" : "check";
          if (!running) void run(mode);
          else {
            if (queued !== "poll") queued = mode;
            if (mode === "poll") abort.abort();
          }
        }
      };
      listen().catch(() => {});

      const start = setImmediate(() => void run("poll"));
      const timer = setInterval(() => void run("poll"), input.interval ?? INTERVAL_MS);
      timer.unref();

      return () => {
        stopped = true;
        clearImmediate(start);
        clearInterval(timer);
        cancelRetry?.();
        abort.abort();
        void Promise.resolve(events.return?.()).catch(() => {});
      };
    },
  };
}
