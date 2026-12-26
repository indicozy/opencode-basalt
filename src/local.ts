import type { Plugin } from "@opencode/plugin";
import type { Client, LocalModel, Target } from "./types.ts";

const TIMEOUT_MS = 1000;
const INTERVAL_MS = 30_000;
const PACKAGE = "@opencode/ai/providers/openai-compatible";

// The key goes to every path except /health, which needs none.
export function createClient(root: string, apiKey: string | undefined, signal?: AbortSignal): Client {
  const get = async (path: string): Promise<Response> => {
    const headers: Record<string, string> = apiKey && path !== "/health" ? { authorization: `Bearer ${apiKey}` } : {};
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const res = await fetch(`${root}${path}`, {
      headers,
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res;
  };
  return {
    root,
    apiKey,
    get,
    getJson: async (path) => (await get(path)).json(),
  };
}

// Returns undefined for a URL that cannot be used; the caller then registers nothing.
export function configured(
  settings: unknown,
  defaultOrigin: string | undefined,
): { baseURL: string; root: string; apiKey: string | undefined } | undefined {
  const record = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {};
  const raw = typeof record.baseURL === "string" ? record.baseURL : defaultOrigin && `${defaultOrigin}/v1`;
  if (!raw) return undefined;
  const baseURL = raw.replace(/\/+$/, "");
  const apiKey = typeof record.apiKey === "string" && record.apiKey !== "" ? record.apiKey : undefined;
  if (!URL.canParse(baseURL)) return undefined;
  const url = new URL(baseURL);
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return { baseURL, root: `${url.origin}${prefix}`, apiKey };
}

interface Slot {
  key: string;
  models: LocalModel[];
  tools: Map<string, boolean>;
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
  inventory: (client: Client, tools: Map<string, boolean>) => Promise<LocalModel[]>;
  interval?: number;
}): Plugin.Plugin {
  return {
    id: input.id,
    async setup(ctx: Plugin.Context) {
      // 127.0.0.1 means nothing in a remote workspace; a configured baseURL still works there.
      const origin = ctx.location.workspaceID === undefined ? input.origin : undefined;
      const slots = new Map<string, Slot>();
      let published = "[]";
      let stopped = false;
      let running = false;
      let queued: "check" | "poll" | undefined;
      let abort = new AbortController();

      // Replayed by OpenCode on every reload, before the user's config is laid over the result.
      await ctx.provider.transform((providers) => {
        for (const [id, slot] of slots) {
          if (slot.models.length === 0) continue;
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
          for (const spec of slot.models) {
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
          ctx.provider.get({ providerID: input.providerID }).then(
            (result) => result.data.settings,
            () => undefined,
          ),
          ctx.provider.list().then(
            (result) => result.data,
            () => undefined,
          ),
        ]);
        const targets: Target[] = [];
        const add = (providerID: string, settings: unknown, fallback?: string) => {
          const found = configured(settings, fallback);
          if (found) targets.push({ providerID, ...found });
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
        await Promise.all(
          targets.map(async (target) => {
            const key = JSON.stringify([target.baseURL, target.apiKey]);
            let slot = slots.get(target.providerID);
            if (slot?.key === key && mode === "check") return;
            if (slot?.key !== key) slots.set(target.providerID, (slot = { key, models: [], tools: new Map() }));
            try {
              const models = await input.inventory(createClient(target.root, target.apiKey, signal), slot.tools);
              if (!signal.aborted) slot.models = models;
            } catch {
              // Keep the last good list through an outage.
            }
          }),
        );
        // A queued run first drops addresses that changed meanwhile, then publishes what was found here.
        if (signal.aborted || queued) return;
        const next = JSON.stringify(
          [...slots]
            .filter(([, slot]) => slot.models.length > 0)
            .map(([id, slot]) => [id, slot.models] as const)
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        );
        if (next === published) return;
        await ctx.provider.reload();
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
      const events = ctx.event.subscribe({ types: ["config.updated", "provider.updated"] })[Symbol.asyncIterator]();
      const listen = async () => {
        while (!stopped) {
          const event = await events.next();
          if (event.done) return;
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
        abort.abort();
        void Promise.resolve(events.return?.()).catch(() => {});
      };
    },
  };
}
