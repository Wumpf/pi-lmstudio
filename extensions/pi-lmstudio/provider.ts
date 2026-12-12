import type { ExtensionAPI, ProviderModelConfig } from "@mariozechner/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_PATH = join(homedir(), ".pi", "agent", "lmstudio.json");
const DEFAULT_URL = "http://127.0.0.1:1234";

interface Endpoint {
  url?: string;
  token?: string;
  providerId?: "lmstudio-auto";
  showAll?: boolean;
  reasoningEffort?: boolean;
  presets?: Record<string, { contextLength?: number; ttlSeconds?: number }>;
}
interface Config extends Endpoint {
  urls?: (Endpoint & { name: string })[];
}
export interface Server extends Endpoint {
  providerName: string;
  url: string;
}

function resolve(value: string) {
  return value.startsWith("$") ? process.env[value.slice(1)] : value;
}

export function resolveServers(config: Config): Server[] {
  const multi = Array.isArray(config.urls) && config.urls.length > 0;
  const servers = new Map<string, Server>();
  if (config.urls !== undefined && !Array.isArray(config.urls)) throw new Error("Invalid urls");
  for (const entry of multi ? config.urls! : [{ ...config, name: "" }]) {
    try {
      if (multi && (typeof entry.name !== "string" || !entry.name.trim())) throw Error();
      const providerName = entry.providerId === "lmstudio-auto" ? "lmstudio-auto"
        : multi ? `lmstudio/${entry.name}` : "lmstudio";
      const url = new URL(resolve(entry.url ?? (multi ? "" : DEFAULT_URL)) ?? "");
      const token = entry.token ? resolve(entry.token) : undefined;
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
          (entry.token && !token) || token?.startsWith("!") || /[\r\n]/.test(token ?? "")) throw Error();
      if (servers.has(providerName)) console.error(`Duplicate ${providerName}; using the last entry.`);
      servers.set(providerName, {
        providerName, url: url.href.replace(/\/+$/, ""), token,
        showAll: (entry.showAll ?? config.showAll) === true,
        reasoningEffort: (entry.reasoningEffort ?? config.reasoningEffort) !== false,
        presets: entry.presets,
      });
    } catch {
      console.error("Skipping invalid LM Studio endpoint. Check name, URL and environment variables.");
    }
  }
  return [...servers.values()];
}

function configuredServers() {
  try {
    return resolveServers(JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolveServers({});
    console.error(`Cannot read ${CONFIG_PATH}. Check the JSON configuration.`);
    return [];
  }
}

export interface Model {
  type: string;
  key: string;
  display_name?: string;
  format?: string | null;
  quantization?: { name?: string } | string;
  selected_variant?: string;
  size_bytes?: number;
  loaded_instances?: { id: string; config?: { context_length?: number } }[];
  max_context_length?: number;
  capabilities?: {
    vision?: boolean;
    trained_for_tool_use?: boolean;
    reasoning?: { allowed_options?: string[]; default?: string };
  };
}

export function positive(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

export function thinking(model: Model, enabled = true) {
  const info = model.capabilities?.reasoning;
  const options = info?.allowed_options;
  if (!enabled || !Array.isArray(options)) return;
  const binary = options.includes("on") && options.every(v => v === "on" || v === "off");
  // Chat Completions uses none, not off. Bionic maps graded effort to on for a toggle.
  const levels = {
    off: options.includes("off") ? "none" : null,
    minimal: null,
    low: options.includes("low") ? "low" : null,
    medium: binary || options.includes("medium") ? "medium" : null,
    high: options.includes("high") ? "high" : null,
    xhigh: null, max: null,
  };
  if (Object.values(levels).filter(Boolean).length < 2) return;
  const preferred = binary && info?.default === "on" ? "medium" : info?.default;
  const defaultLevel = (["off", "low", "medium", "high"] as const).find(k => k === preferred && levels[k]);
  return { levels, defaultLevel };
}

export function describe(m: Model, showAll = false) {
  const instances = m.loaded_instances ?? [];
  const active = instances.find(i => i.id === m.key) ?? instances[0];
  const loaded = active?.config?.context_length;
  const max = positive(m.max_context_length) ? m.max_context_length : undefined;
  const context = positive(loaded) ? loaded : undefined;
  const quant = typeof m.quantization === "string" ? m.quantization : m.quantization?.name;
  const variant = quant ?? m.selected_variant?.split("@")[1];
  const title = m.display_name || m.key;
  const compactName = `${title}${variant ? ` · ${variant}` : ""} [${active ? "loaded" : "unloaded"}]`;
  const tools = m.capabilities?.trained_for_tool_use;
  const tags = [active ? `loaded ×${instances.length}` : "disk", m.format?.toUpperCase(),
    variant, m.capabilities?.vision && "vision",
    showAll && (tools === false ? "no tools" : tools === true ? "tools" : "tools ?"),
    active ? `ctx ${context ?? "?"}/${max ?? "?"}` : `max ${max ?? "?"}`];
  return { compactName, name: `${tags.filter(Boolean).join(" · ")} — ${title}`,
    contextWindow: context ?? max ?? 8192 };
}

export function selectable(model: Model, server: Server) {
  return server.showAll || model.capabilities?.trained_for_tool_use !== false;
}

export function mapModels(models: Model[], server: Server): ProviderModelConfig[] {
  return models.filter(m => selectable(m, server)).map(m => {
    const { compactName, contextWindow } = describe(m);
    const control = thinking(m, server.reasoningEffort);
    return {
      id: m.key, name: compactName, reasoning: !!control, thinkingLevelMap: control?.levels,
      compat: {
        supportsReasoningEffort: !!control, maxTokensField: "max_tokens",
        supportsDeveloperRole: false, supportsStore: false,
      },
      input: m.capabilities?.vision ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow, maxTokens: Math.max(1, Math.min(32768, Math.floor(contextWindow / 2))),
    };
  });
}

export async function request<T>(server: Server, suffix = "", body?: object, timeout = 2000): Promise<T> {
  const headers: Record<string, string> = {};
  if (server.token) headers.Authorization = `Bearer ${server.token}`;
  if (body) headers["Content-Type"] = "application/json";
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetch(`${server.url}/api/v1/models${suffix}`, {
      method: body ? "POST" : "GET", headers, body: JSON.stringify(body), signal, redirect: "error",
    });
    if (!response.ok) throw new Error(`LM Studio HTTP ${response.status}`);
    return await response.json() as T;
  } catch (error) {
    if (signal.aborted) throw new Error("LM Studio request timed out");
    if (error instanceof SyntaxError) throw new Error("Invalid LM Studio JSON response");
    throw error;
  }
}

export async function discover(server: Server) {
  const data = await request<{ models: Model[] }>(server);
  if (!Array.isArray(data?.models)) throw new Error("Invalid LM Studio model list");
  return data.models.filter(m => m?.type === "llm" && typeof m.key === "string" && m.key)
    .sort((a, b) => Number(!!b.loaded_instances?.length) - Number(!!a.loaded_instances?.length));
}

export interface Catalog {
  server: Server;
  models: Model[];
  error?: string;
  refused?: boolean;
}

export function createProvider(pi: ExtensionAPI, readServers = configuredServers) {
  let registered = new Set<string>();
  async function sync() {
    const next = new Set<string>();
    const results = await Promise.all(readServers().map(async (server): Promise<Catalog> => {
      try {
        const models = await discover(server);
        const visible = mapModels(models, server);
        if (visible.length) {
          pi.registerProvider(server.providerName, {
            baseUrl: `${server.url}/v1/`, api: "openai-completions", models: visible,
            apiKey: server.token || "lmstudio", authHeader: !!server.token,
          });
          next.add(server.providerName);
        }
        return { server, models };
      } catch (error) {
        return { server, models: [], error: error instanceof Error ? error.message : "Discovery failed",
          refused: (error as { cause?: NodeJS.ErrnoException })?.cause?.code === "ECONNREFUSED" };
      }
    }));
    for (const id of registered) if (!next.has(id)) pi.unregisterProvider(id);
    registered = next;
    return results;
  }
  // Serialize refreshes so an old response cannot overwrite a post-action refresh.
  let pending = Promise.resolve<Catalog[]>([]);
  function refresh() {
    pending = pending.then(sync, sync);
    return pending;
  }
  // A JIT load can change the window before the first tool result comes back.
  let refreshed = false;
  pi.on("agent_start", async () => { refreshed = false; });
  pi.on("message_end", async event => {
    if (!refreshed && event.message.role === "assistant") {
      refreshed = true;
      await refresh();
    }
  });
  pi.on("agent_end", async () => {
    if (!refreshed) await refresh();
  });
  pi.registerCommand("lmstudio-refresh", {
    description: "Refresh LM Studio providers",
    async handler(_, ctx) {
      const catalogs = await refresh();
      ctx.ui.notify(catalogs.map(summary).join("\n") || "No configured LM Studio endpoints", "info");
    },
  });
  return refresh;
}

export function summary({ server, models, error }: Catalog) {
  const loaded = models.reduce((n, m) => n + (m.loaded_instances?.length ?? 0), 0);
  return `${server.providerName} (${server.url}): ${error ?? `${models.length} LLMs, ${loaded} loaded instances`}`;
}
