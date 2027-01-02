import { BasaltError, type BasaltClient, type BasaltDiscoveryIssue, type BasaltHealth, type BasaltModel } from "basalt-typescript-sdk";
import type { InventoryOptions, LocalModel } from "./types.ts";

export const ORIGIN = "http://127.0.0.1:8080";
export const PROVIDER_ID = "basalt";
export const NAME = "Basalt";

const DEFAULT_CONTEXT = 32768;
const MIN_CONTEXT = 1024;
const MAX_OUTPUT = 32000;
const MAX_ROWS = 200;
const MAX_ID = 200;
const MAX_PROPS_CONCURRENCY = 4;
// Lowest first; unknown effort names keep their server order after these.
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const isValidId = (id: string): boolean =>
  id !== "" && id.length <= MAX_ID && !id.includes("#") && !/\p{Cc}/u.test(id);

const tokens = (value: number | null | undefined): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_CONTEXT ? value : undefined;

const effortRank = (effort: string): number => {
  const index = EFFORT_ORDER.indexOf(effort);
  return index === -1 ? EFFORT_ORDER.length : index;
};

let activeProps = 0;
const propsWaiters: (() => void)[] = [];

function releasePropsSlot() {
  const next = propsWaiters.shift();
  if (next) next();
  else activeProps--;
}

async function acquirePropsSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  if (activeProps < MAX_PROPS_CONCURRENCY) {
    activeProps++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const waiter = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const index = propsWaiters.indexOf(waiter);
      if (index !== -1) propsWaiters.splice(index, 1);
      reject(signal?.reason ?? new Error("aborted"));
    };
    propsWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function withPropsLimit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  await acquirePropsSlot(signal);
  try {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    return await fn();
  } finally {
    releasePropsSlot();
  }
}

function filterModels(
  models: readonly BasaltModel[],
  complete: boolean,
): { rows: BasaltModel[]; complete: boolean } {
  const deduped = models
    .filter((row) => isValidId(row.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .filter((row, index, all) => index === 0 || all[index - 1].id !== row.id);
  const rows = deduped.slice(0, MAX_ROWS);
  return { rows, complete: complete && deduped.length <= MAX_ROWS };
}

function checkHealth(health: BasaltHealth, hasApiKey?: boolean) {
  if (health.status === "starting") throw new Error("Basalt is starting");
  if (health.apiKey === true && !hasApiKey) {
    throw new BasaltError({ kind: "unauthorized", operation: "health", surface: "api" });
  }
}

export async function discover(
  client: Pick<BasaltClient, "health" | "listModels">,
  options?: { hasApiKey?: boolean; signal?: AbortSignal },
): Promise<{
  health: BasaltHealth;
  rows: BasaltModel[];
  complete: boolean;
  issues: readonly BasaltDiscoveryIssue[];
}> {
  const request = options?.signal ? { signal: options.signal } : undefined;
  const health = await client.health(request);
  checkHealth(health, options?.hasApiKey);

  const list = await client.listModels(request);
  const { rows, complete } = filterModels(list.models, list.complete);
  return { health, rows, complete, issues: list.issues };
}

export function model(row: BasaltModel, extra: { health: BasaltHealth; toolCalls?: boolean }): LocalModel {
  const observations = new Map<string, number>();
  if (row.contextSource !== null && row.contextLength !== null) {
    observations.set(row.contextSource, row.contextLength);
  }
  for (const conflict of row.contextConflicts) {
    observations.set(conflict.source, conflict.tokens);
  }
  if (!observations.has("health") && extra.health.model === row.id && extra.health.maxContext !== null) {
    observations.set("health", extra.health.maxContext);
  }

  const context =
    tokens(observations.get("context_length")) ??
    tokens(observations.get("meta")) ??
    tokens(observations.get("health")) ??
    DEFAULT_CONTEXT;

  const efforts = [...new Set(row.reasoning?.supportedEfforts ?? [])]
    .filter((effort) => effort !== "")
    .map((effort, index) => ({ effort, index }))
    .sort((a, b) => effortRank(a.effort) - effortRank(b.effort) || a.index - b.index)
    .map(({ effort }) => ({ id: effort, settings: { reasoningEffort: effort } }));

  const mapped: LocalModel = {
    id: row.id,
    name: row.id,
    tools: extra.toolCalls !== false,
    vision: row.capabilities.vision === true || (row.inputModalities?.includes("image") ?? false),
    context,
    output: Math.min(MAX_OUTPUT, Math.floor(context / 2)),
  };
  if (efforts.length > 0) mapped.variants = efforts;
  return mapped;
}

// Basalt reports tool support per model in /props only. Asked once per loaded model: an unloaded one has no answer yet,
// and /props can wait for a load in progress. A model that leaves "loaded" is asked again after its next load.
async function learnTools(
  client: Pick<BasaltClient, "props">,
  rows: BasaltModel[],
  tools: Map<string, boolean>,
  complete: boolean,
  signal?: AbortSignal,
) {
  if (complete) {
    const loaded = new Set(rows.filter((row) => row.state === "loaded").map((row) => row.id));
    for (const id of [...tools.keys()]) {
      if (!loaded.has(id)) tools.delete(id);
    }
  } else {
    for (const row of rows) if (row.state !== "loaded") tools.delete(row.id);
  }
  const unknown = rows.filter((row) => row.state === "loaded" && !tools.has(row.id));
  await Promise.all(
    unknown.map(async (row) => {
      try {
        const props = await withPropsLimit(
          () => client.props({ model: row.id, ...(signal && { signal }) }),
          signal,
        );
        if (signal?.aborted) return;
        const matches =
          props.modelAlias !== null &&
          (props.modelAlias === row.id || (row.parent !== null && props.modelAlias === row.parent));
        if (!matches) return;
        tools.set(row.id, props.templateCaps.tools !== false);
      } catch (error) {
        if (signal?.aborted) throw error;
        // Tools stay on until the server answers.
      }
    }),
  );
}

// A failed row is listed only if this slot already lists it: Basalt retries a failed load, so a one-off failure stays reachable.
export async function inventory(
  client: Pick<BasaltClient, "health" | "listModels" | "props">,
  tools: Map<string, boolean>,
  options?: InventoryOptions,
): Promise<LocalModel[]> {
  const previous = options?.previous ?? [];
  const listed = new Set(previous.map((entry) => entry.id));
  let health: BasaltHealth;
  let found: BasaltModel[];
  let complete: boolean;
  if (options?.snapshot) {
    checkHealth(options.snapshot.health, options.hasApiKey);
    health = options.snapshot.health;
    ({ rows: found, complete } = filterModels(options.snapshot.models, options.snapshot.complete));
  } else {
    ({ health, rows: found, complete } = await discover(client, {
      hasApiKey: options?.hasApiKey,
      signal: options?.signal,
    }));
  }
  const rows = found.filter((row) => row.state !== "failed" || listed.has(row.id));
  await learnTools(client, rows, tools, complete, options?.signal);
  const mapped = rows.map((row) => model(row, { health, toolCalls: tools.get(row.id) }));
  if (complete || previous.length === 0) return mapped;
  const seen = new Set(mapped.map((entry) => entry.id));
  return [...mapped, ...previous.filter((entry) => !seen.has(entry.id))]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_ROWS);
}
