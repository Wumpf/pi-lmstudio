import { execFile } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import {
  describe, discover, positive, request, selectable, summary, thinking,
  type Catalog, type Model, type Server,
} from "./provider.ts";

type UI = ExtensionCommandContext["ui"];
type Refresh = () => Promise<Catalog[]>;

// lms talks to the local app, not an arbitrary REST base URL. Never infer locality from DNS.
export function local(server: Server) {
  const url = new URL(server.url);
  return url.protocol === "http:" && url.pathname === "/" &&
    ["127.0.0.1", "localhost"].includes(url.hostname);
}

function cli(server: Server, args: string[], timeout = 30000): Promise<string> {
  if (!local(server)) throw new Error("Local lms is disabled for this endpoint");
  return new Promise((resolve, reject) => {
    const child = execFile("lms", args, { timeout, windowsHide: true, encoding: "utf8" }, (error, out, err) => {
      const message = stripVTControlCharacters(`${out}\n${err}`).trim().slice(-1800);
      if (error) reject(new Error(`lms failed (${error.code ?? "timeout"}). ${message || "Check PATH and lms version."}`));
      else resolve(message);
    });
    child.stdin?.end();
  });
}

async function pick<T>(ui: UI, title: string, items: T[], label: (item: T) => string) {
  const labels = items.map((item, i) => `${i + 1}. ${stripVTControlCharacters(label(item)).replace(/[\r\n]/g, " ")}`);
  const answer = await ui.select(title, labels);
  return answer ? items[labels.indexOf(answer)] : undefined;
}

function status(m: Model) {
  const info = m.capabilities?.reasoning;
  return [m.key, describe(m, true).name,
    positive(m.size_bytes) && `Disk: ${(m.size_bytes / 2 ** 30).toFixed(2)} GiB`,
    `Reasoning: ${info?.allowed_options?.join(", ") || "unknown"}; default ${info?.default ?? "unknown"}`,
    ...(m.loaded_instances ?? []).map(i => `${i.id}: ctx ${i.config?.context_length ?? "?"}`),
  ].filter(Boolean).join("\n");
}

async function contextLength(ui: UI, model: Model, preset?: number) {
  const max = model.max_context_length;
  const value = await ui.input(`Context tokens (max ${max ?? "unknown"}); blank = ${preset ?? "server default"}`);
  if (value === undefined) return;
  const n = value.trim() ? Number(value) : preset;
  if (n !== undefined && (!positive(n) || (positive(max) && n > max))) throw new Error("Invalid context length");
  return { context_length: n };
}

async function load(ui: UI, server: Server, model: Model, mode: "Load" | "Load with idle TTL" | "Estimate memory") {
  const preset = server.presets?.[model.key];
  const options = await contextLength(ui, model, preset?.contextLength);
  if (!options) return;
  const args = ["load", model.key];
  if (mode !== "Load" && !/^[\w][\w./@+:-]*$/.test(model.key)) throw new Error("Not a safe lms model key");
  if (options.context_length) args.push("--context-length", String(options.context_length));
  if (mode === "Estimate memory") {
    ui.notify(await cli(server, [...args, "--estimate-only"]), "info");
    return;
  }
  let ttl: number | undefined;
  if (mode === "Load with idle TTL") {
    const value = await ui.input(`Idle seconds${preset?.ttlSeconds ? ` (blank = ${preset.ttlSeconds})` : ""}`);
    if (value === undefined) return;
    ttl = value.trim() ? Number(value) : preset?.ttlSeconds;
    if (!positive(ttl)) throw new Error("Invalid idle TTL");
  }
  if (!await ui.confirm(mode, `${model.key} on ${server.url}\nContext: ${options.context_length ?? "default"}` +
      (ttl ? `\nLocal lms; LM Studio will unload after ${ttl}s idle.` : ""))) return;
  const current = (await discover(server)).find(m => m.key === model.key);
  if (!current || !Array.isArray(current.loaded_instances) || current.loaded_instances.length) {
    throw new Error("Model missing, already loaded or state unknown. Refresh before loading.");
  }
  if (ttl) {
    ui.notify(await cli(server, [...args, "--ttl", String(ttl)], 180000) || "lms finished", "info");
  } else {
    const result = await request<{ instance_id: string }>(server, "/load", { model: model.key, ...options }, 180000);
    if (!result?.instance_id) throw new Error("Missing loaded instance ID");
    ui.notify(`Loaded ${result.instance_id}`, "info");
  }
}

async function unload(ui: UI, server: Server, model: Model) {
  const instance = await pick(ui, "Unload which instance?", model.loaded_instances ?? [],
    i => `${i.id} · ctx ${i.config?.context_length ?? "?"}`);
  if (!instance?.id || !await ui.confirm("Unload instance?", `${server.url}\n${model.key}: ${instance.id}\nThis can interrupt other sessions and apps.`)) return;
  const current = (await discover(server)).find(m => m.key === model.key);
  if (!current?.loaded_instances?.some(i => i.id === instance.id && i.config?.context_length === instance.config?.context_length)) {
    throw new Error("Instance changed. Refresh and select again.");
  }
  const result = await request<{ instance_id: string }>(server, "/unload", { instance_id: instance.id }, 30000);
  if (result?.instance_id !== instance.id) throw new Error("Unexpected unload response");
  ui.notify(`Unloaded ${instance.id}`, "info");
}

const repo = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;
async function search(ui: UI) {
  const format = await ui.select("Search public Hugging Face models", ["gguf", "mlx"]);
  if (!format) return;
  const query = await ui.input("Send search to huggingface.co (no LM Studio credentials)");
  if (!query?.trim()) return;
  const params = new URLSearchParams({ search: query.trim(), filter: format, limit: "20" });
  const response = await fetch(`https://huggingface.co/api/models?${params}`, {
    signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Hugging Face HTTP ${response.status}`);
  const results = await response.json() as { id: string }[];
  const ids = results.map(r => r.id).filter(id => repo.test(id));
  if (!ids.length) throw new Error("No matching public models");
  const id = await ui.select("Choose a repository (not all models are compatible)", ids);
  return id && `https://huggingface.co/${id}`;
}

interface Job { status: string; job_id?: string; total_size_bytes?: number }
async function download(ui: UI, server: Server, action: string) {
  let job: Job;
  if (action === "Download status") {
    const id = await ui.input("Download job ID");
    if (!id) return;
    if (!/^[\w-]+$/.test(id)) throw new Error("Invalid job ID");
    job = await request<Job>(server, `/download/status/${id}`, undefined, 10000);
  } else {
    const model = action === "Search Hugging Face" ? await search(ui) :
      (await ui.input("Catalog owner/model or https://huggingface.co/owner/repo"))?.trim();
    if (!model) return;
    const hf = model.startsWith("https://huggingface.co/");
    if (!repo.test(model.replace(/^https:\/\/huggingface\.co\//, ""))) throw new Error("Invalid repository or catalog ID");
    const quant = hf ? await ui.input("Quantization (blank = server default)") : "";
    if (quant === undefined || !await ui.confirm("Download model?", `${model} ${quant}\nDestination: ${server.url}`)) return;
    job = await request<Job>(server, "/download", { model, quantization: quant.trim() || undefined }, 30000);
  }
  ui.notify(`${job.status} ${job.job_id ?? ""}` + (job.total_size_bytes ? ` · ${job.total_size_bytes} bytes total` : ""),
    job.status === "failed" ? "error" : "info");
}

async function switchSession(pi: ExtensionAPI, ctx: ExtensionCommandContext, version: string, server: Server, model: Model) {
  // Older Pi versions write defaults from setModel. Fail closed on unknown versions.
  if (!/^1\.\d+\.\d+$/.test(version)) throw new Error("Session switch requires Pi 1.x (tested on 1.10.0)");
  if (!ctx.isIdle()) throw new Error("Wait until Pi is idle before switching");
  const target = ctx.modelRegistry.find(server.providerName, model.key);
  if (!target || target.baseUrl !== `${server.url}/v1/` || !await pi.setModel(target)) {
    throw new Error("Model unavailable. Refresh and try again.");
  }
  const level = thinking(model, server.reasoningEffort)?.defaultLevel;
  if (level) pi.setThinkingLevel(level);
  ctx.ui.notify(`Session: ${server.providerName}/${model.key}`, "info");
}

export function registerControls(pi: ExtensionAPI, refresh: Refresh, version: string) {
  pi.registerCommand("lms", {
    description: "Inspect LM Studio, switch session model or manage a specific endpoint",
    async handler(_, ctx) {
      const { ui } = ctx;
      if (!ctx.hasUI) return ui.notify("/lms requires an interactive session", "warning");
      try {
        const catalogs = await refresh();
        if (!catalogs.length) throw new Error("No valid LM Studio endpoints");
        const selected = catalogs.length === 1 ? catalogs[0] : await pick(ui, "LM Studio endpoint", catalogs, summary);
        if (!selected) return;
        const { server, models, error, refused } = selected;
        const actions = ["Refresh", "Status"];
        if (!error) actions.push("Download", "Search Hugging Face", "Download status");
        if (refused && local(server)) actions.push("Start server");
        const labels = models.map((m, i) => stripVTControlCharacters(`${i + 1}. ${describe(m, true).name} · ${m.key}`).replace(/[\r\n]/g, " "));
        const choice = await ui.select(summary(selected), [...labels, ...actions]);
        if (!choice) return;
        const model = models[labels.indexOf(choice)];
        if (model) {
          const options = ["Status"];
          if (selectable(model, server)) options.unshift("Switch session");
          if (model.loaded_instances?.length) options.push("Unload instance");
          else if (model.loaded_instances) {
            options.push("Load");
            if (local(server)) options.push("Estimate memory", "Load with idle TTL");
          }
          const action = await ui.select(`${model.key} @ ${server.url}`, options);
          if (!action) return;
          if (action === "Status") return ui.notify(status(model), "info");
          if (action === "Switch session") return await switchSession(pi, ctx, version, server, model);
          if (action === "Unload instance") await unload(ui, server, model);
          if (action === "Load" || action === "Load with idle TTL" || action === "Estimate memory") {
            await load(ui, server, model, action);
          }
        } else if (choice === "Status") {
          return ui.notify([summary(selected), ...models.filter(m => m.loaded_instances?.length).map(status)].join("\n"), "info");
        } else if (choice === "Start server" && refused && local(server)) {
          const port = new URL(server.url).port || "80";
          if (!await ui.confirm("Start local LM Studio?", `Bind 127.0.0.1:${port}`)) return;
          ui.notify(await cli(server, ["server", "start", "--bind", "127.0.0.1", "--port", port]), "info");
        } else if (["Download", "Search Hugging Face", "Download status"].includes(choice)) {
          await download(ui, server, choice);
        }
        const updated = await refresh();
        if (choice === "Refresh") ui.notify(updated.map(summary).join("\n"), "info");
      } catch (error) {
        ui.notify(`${error instanceof Error ? error.message : "LM Studio error"}. Check status before retrying.`, "error");
      }
    },
  });
}
