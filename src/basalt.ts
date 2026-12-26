import type { BasaltHealth, BasaltRow, Client, LocalModel } from "./types.ts";

export const ORIGIN = "http://127.0.0.1:8080";
export const PROVIDER_ID = "basalt";
export const NAME = "Basalt";

const DEFAULT_CONTEXT = 32768;
const MAX_OUTPUT = 32000;
// Lowest first; unknown effort names keep their server order after these.
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRow = (value: unknown): value is BasaltRow =>
  isObject(value) && typeof value.id === "string" && value.id !== "" && !value.id.includes("#");

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];

const effortRank = (effort: string): number => {
  const index = EFFORT_ORDER.indexOf(effort);
  return index === -1 ? EFFORT_ORDER.length : index;
};

export async function discover(
  client: Pick<Client, "apiKey" | "getJson">,
): Promise<{ health: BasaltHealth; rows: BasaltRow[] }> {
  const health = await client.getJson("/health");
  if (!isObject(health) || health.service !== "basalt") throw new Error("not a Basalt server");
  if (health.status === "starting") throw new Error("Basalt is starting");
  if (health.api_key === true && !client.apiKey) throw new Error("Basalt needs an API key");

  const body = await client.getJson("/v1/models");
  if (!isObject(body) || !Array.isArray(body.data)) throw new Error("bad model list");
  const rows = body.data.filter(isRow).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { health, rows };
}

export function model(row: BasaltRow, extra: { health: BasaltHealth; toolCalls?: boolean }): LocalModel {
  const context =
    positive(row.context_length) ??
    positive(row.meta?.n_ctx) ??
    (extra.health.model === row.id ? positive(extra.health.max_context) : undefined) ??
    DEFAULT_CONTEXT;

  const efforts = strings(row.reasoning?.supported_efforts)
    .map((effort, index) => ({ effort, index }))
    .sort((a, b) => effortRank(a.effort) - effortRank(b.effort) || a.index - b.index)
    .map(({ effort }) => ({ id: effort, settings: { reasoningEffort: effort } }));

  const mapped: LocalModel = {
    id: row.id,
    name: row.id,
    tools: extra.toolCalls !== false,
    vision: strings(row.architecture?.input_modalities).includes("image"),
    context,
    output: Math.min(MAX_OUTPUT, Math.floor(context / 2)),
  };
  if (efforts.length > 0) mapped.variants = efforts;
  return mapped;
}

// Basalt reports tool support per model in /props only. Asked once per loaded model: an unloaded one has no answer yet,
// and /props can wait for a load in progress.
async function learnTools(client: Pick<Client, "getJson">, rows: BasaltRow[], tools: Map<string, boolean>) {
  const unknown = rows.filter((row) => row.status?.value === "loaded" && !tools.has(row.id));
  await Promise.all(
    unknown.map(async (row) => {
      try {
        const props = await client.getJson(`/props?model=${encodeURIComponent(row.id)}`);
        const caps = isObject(props) ? props.chat_template_caps : undefined;
        tools.set(row.id, !isObject(caps) || caps.supports_tool_calls !== false);
      } catch {
        // Tools stay on until the server answers.
      }
    }),
  );
}

export async function inventory(client: Client, tools: Map<string, boolean>): Promise<LocalModel[]> {
  const { health, rows } = await discover(client);
  await learnTools(client, rows, tools);
  return rows.map((row) => model(row, { health, toolCalls: tools.get(row.id) }));
}
