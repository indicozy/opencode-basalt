import type { BasaltDiscoverySnapshot } from "basalt-typescript-sdk";

export type { BasaltClient, BasaltDiscoverySnapshot, BasaltHealth, BasaltModel } from "basalt-typescript-sdk";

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
  apiKey: string | undefined;
}

export interface InventoryOptions {
  hasApiKey?: boolean;
  previous?: readonly LocalModel[];
  signal?: AbortSignal;
  snapshot?: BasaltDiscoverySnapshot;
}
