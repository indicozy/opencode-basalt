// Server JSON is untrusted: every field is unknown until basalt.ts checks it.
export interface BasaltRow {
  id: string;
  status?: { value?: unknown };
  meta?: { n_ctx?: unknown };
  context_length?: unknown;
  architecture?: { input_modalities?: unknown };
  reasoning?: { supported_efforts?: unknown; default_effort?: unknown };
}

export type BasaltHealth = Record<string, unknown>;

export interface LocalModel {
  id: string;
  name?: string;
  tools?: boolean;
  vision?: boolean;
  context?: number;
  output?: number;
  variants?: { id: string; settings: { reasoningEffort: string } }[];
}

export interface Target {
  providerID: string;
  baseURL: string;
  root: string;
  apiKey?: string;
  managed: "default" | "adopted";
}

export interface Client {
  root: string;
  apiKey: string | undefined;
  get(path: string): Promise<Response>;
  getJson(path: string): Promise<unknown>;
}
