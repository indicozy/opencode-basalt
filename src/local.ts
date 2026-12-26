import type { Client } from "./types.ts";

const TIMEOUT_MS = 1000;

// The key goes to every path except /health, which needs none.
export function createClient(root: string, apiKey: string | undefined): Client {
  const get = async (path: string): Promise<Response> => {
    const headers: Record<string, string> = apiKey && path !== "/health" ? { authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch(`${root}${path}`, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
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
  defaultOrigin: string,
): { baseURL: string; root: string; apiKey: string | undefined } | undefined {
  const record = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>) : {};
  const raw = typeof record.baseURL === "string" ? record.baseURL : `${defaultOrigin}/v1`;
  const baseURL = raw.replace(/\/+$/, "");
  const apiKey = typeof record.apiKey === "string" && record.apiKey !== "" ? record.apiKey : undefined;
  if (!URL.canParse(baseURL)) return undefined;
  const url = new URL(baseURL);
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return { baseURL, root: `${url.origin}${prefix}`, apiKey };
}
