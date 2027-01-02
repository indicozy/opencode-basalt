import type { Plugin } from "@opencode/plugin";

// The part of the user's config these tests write: provider settings and per-model limits.
export interface UserConfig {
  provider?: Record<
    string,
    {
      settings?: Record<string, unknown>;
      models?: Record<string, { limit?: { context?: number; output?: number } }>;
    }
  >;
}

export interface FakeModel {
  id: string;
  modelID: string;
  name: string;
  capabilities: { tools: boolean; input: string[]; output: string[] };
  limit: { context: number; output: number };
  variants: unknown[];
}

export interface FakeProvider {
  id: string;
  name: string;
  activation: string;
  package: string;
  settings: Record<string, unknown>;
  integrationID?: string;
  models: Map<string, FakeModel>;
}

export interface FakeEvent {
  type: string;
}

export interface FakeContext {
  context: Plugin.Context;
  // Number of provider.reload() calls.
  reloads(): number;
  // Model IDs per provider after each reload, in order.
  history: Record<string, string[]>[];
  // Number of provider.get() and provider.list() calls.
  getCalls(): number;
  listCalls(): number;
  // Event subscriptions that have not been ended yet.
  openSubscriptions(): number;
  // Current composed view, as of the last reload or config application.
  provider(providerID: string): FakeProvider | undefined;
  model(providerID: string, modelID: string): FakeModel | undefined;
  modelIDs(providerID: string): string[];
  setConfig(config: UserConfig, options?: { applyAfterMs?: number }): Promise<void>;
  failList(on?: boolean): void;
  failGetNext(error?: Error): void;
  failNextEvent(error?: Error): void;
  hangNext(call: "get" | "list" | "reload"): void;
}

interface Subscriber {
  types: string[] | undefined;
  push(event: FakeEvent): void;
  fail(error: Error): void;
  close(): void;
}

const freshProvider = (id: string): FakeProvider => ({
  id,
  name: id,
  activation: "auto",
  package: "",
  settings: {},
  models: new Map(),
});

const freshModel = (id: string): FakeModel => ({
  id,
  modelID: id,
  name: id,
  capabilities: { tools: false, input: ["text"], output: ["text"] },
  limit: { context: 0, output: 0 },
  variants: [],
});

export function createFakeContext(options: { workspaceID?: string; config?: UserConfig } = {}): FakeContext {
  let config: UserConfig = options.config ?? {};
  const transforms: ((editor: unknown) => void)[] = [];
  const subscribers = new Set<Subscriber>();
  let reloadCount = 0;
  let getCount = 0;
  let listCount = 0;
  let listFails = false;
  let nextGetError: Error | undefined;
  const hangs = new Set<string>();
  let view = compose();
  const history: Record<string, string[]>[] = [];

  function emit(event: FakeEvent) {
    for (const sub of subscribers) sub.push(event);
  }

  function ensureProvider(providers: Map<string, FakeProvider>, id: string): FakeProvider {
    let provider = providers.get(id);
    if (!provider) providers.set(id, (provider = freshProvider(id)));
    return provider;
  }

  // Same shape as OpenCode's provider editor: transforms run on an empty map, then the user's config is laid over.
  function compose(): Map<string, FakeProvider> {
    const providers = new Map<string, FakeProvider>();
    const editor = {
      get: (id: string) => providers.get(id),
      update: (id: string, fn: (provider: FakeProvider) => void) => fn(ensureProvider(providers, id)),
      models: {
        update: (id: string, modelID: string, fn: (model: FakeModel) => void) => {
          const provider = ensureProvider(providers, id);
          let model = provider.models.get(modelID);
          if (!model) provider.models.set(modelID, (model = freshModel(modelID)));
          fn(model);
        },
        remove: (id: string, modelID: string) => {
          providers.get(id)?.models.delete(modelID);
        },
      },
    };
    for (const transform of transforms) transform(editor);
    for (const [id, entry] of Object.entries(config.provider ?? {})) {
      const provider = ensureProvider(providers, id);
      provider.activation = "enabled";
      provider.settings = { ...provider.settings, ...entry.settings };
      for (const [modelID, modelEntry] of Object.entries(entry.models ?? {})) {
        let model = provider.models.get(modelID);
        if (!model) provider.models.set(modelID, (model = freshModel(modelID)));
        model.limit = { ...model.limit, ...modelEntry.limit };
      }
    }
    return providers;
  }

  const modelsByProvider = (): Record<string, string[]> =>
    Object.fromEntries([...view].filter(([, p]) => p.models.size > 0).map(([id, p]) => [id, [...p.models.keys()]]));

  const context = {
    location: { workspaceID: options.workspaceID },
    provider: {
      transform(fn: (editor: unknown) => void) {
        transforms.push(fn);
      },
      async get({ providerID }: { providerID: string }) {
        if (hangs.delete("get")) return new Promise<never>(() => {});
        getCount++;
        if (nextGetError) {
          const error = nextGetError;
          nextGetError = undefined;
          throw error;
        }
        const provider = view.get(providerID);
        if (!provider) throw new Error(`unknown provider ${providerID}`);
        return { data: provider };
      },
      async list() {
        if (hangs.delete("list")) return new Promise<never>(() => {});
        listCount++;
        if (listFails) throw new Error("list failed");
        return { data: [...view.values()] };
      },
      async reload() {
        if (hangs.delete("reload")) return new Promise<never>(() => {});
        reloadCount++;
        view = compose();
        history.push(modelsByProvider());
        emit({ type: "provider.updated" });
      },
    },
    event: {
      subscribe(input: { types?: string[] } = {}) {
        const queue: FakeEvent[] = [];
        const errors: Error[] = [];
        const waiting: {
          resolve: (result: IteratorResult<FakeEvent>) => void;
          reject: (error: unknown) => void;
        }[] = [];
        let open = true;
        const sub: Subscriber = {
          types: input.types,
          push(event) {
            if (!open || (input.types && !input.types.includes(event.type))) return;
            const entry = waiting.shift();
            if (entry) entry.resolve({ value: event, done: false });
            else queue.push(event);
          },
          fail(error) {
            if (!open) return;
            const entry = waiting.shift();
            if (entry) entry.reject(error);
            else errors.push(error);
          },
          close() {
            open = false;
            subscribers.delete(sub);
            for (const entry of waiting.splice(0)) entry.resolve({ value: undefined, done: true });
          },
        };
        subscribers.add(sub);
        const iterator: AsyncIterableIterator<FakeEvent> = {
          next() {
            const error = errors.shift();
            if (error) return Promise.reject(error);
            const event = queue.shift();
            if (event) return Promise.resolve({ value: event, done: false });
            if (!open) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
          },
          return() {
            sub.close();
            return Promise.resolve({ value: undefined, done: true });
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        return { [Symbol.asyncIterator]: () => iterator };
      },
    },
  };

  return {
    context: context as unknown as Plugin.Context,
    reloads: () => reloadCount,
    history,
    getCalls: () => getCount,
    listCalls: () => listCount,
    openSubscriptions: () => subscribers.size,
    provider: (providerID) => view.get(providerID),
    model: (providerID, modelID) => view.get(providerID)?.models.get(modelID),
    modelIDs: (providerID) => [...(view.get(providerID)?.models.keys() ?? [])],
    setConfig(next, { applyAfterMs = 0 } = {}) {
      emit({ type: "config.updated" });
      return new Promise((resolve) => {
        setTimeout(() => {
          config = next;
          view = compose();
          emit({ type: "provider.updated" });
          resolve();
        }, applyAfterMs);
      });
    },
    failList(on = true) {
      listFails = on;
    },
    failGetNext(error = new Error("get failed")) {
      nextGetError = error;
    },
    failNextEvent(error = new Error("event stream failed")) {
      for (const sub of [...subscribers]) sub.fail(error);
    },
    hangNext(call) {
      hangs.add(call);
    },
  };
}
