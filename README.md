# pi-lmstudio

Use LM Studio or Bionic models in Pi without changing runtimes. Discovery uses LM Studio’s native REST API. Chat uses Pi’s OpenAI Chat Completions adapter, including streaming, images and tools. `/lms` adds optional, explicit management actions.

## Try this checkout

Use Pi 1.x (tested with 1.10.0) and an LM Studio server with the native v1 API (LM Studio 0.4.0 or later). From this checkout:

```sh
pi -e ./extensions/pi-lmstudio/index.ts
```

Run only one extension that owns a given provider ID. In particular, do not enable an old `lmstudio-auto` provider at the same time as its replacement. No global installation or extra runtime packages are needed. `lms` on `PATH` is optional.

- `/model` lists available chat models. `/lmstudio-refresh` reads the configuration again, checks all configured endpoints and reports their status.
- `/lms` opens an interactive endpoint and model picker. **Switch session** selects a model without loading it. Sending a prompt can trigger LM Studio’s own just-in-time (JIT) loading and eviction policies.
- The extension never writes `models.json` or `settings.json`. It registers providers in memory and uses Pi’s session APIs. Pi can record changes in the session transcript. It does not need a saved default. Do not use Pi’s separate **save default** action if you want a session-only change. `/lms` refuses to switch on older or unrecognized Pi versions because older setters could save defaults.

## Configuration

Without a configuration file the endpoint is `http://127.0.0.1:1234`, provider `lmstudio`. The only file this extension reads for configuration is `~/.pi/agent/lmstudio.json`. It does not create it. Use a server root, **not** a URL ending in `/v1` or `/api/v1`.

Single server (all fields optional):

```json
{
  "url": "$LM_STUDIO_URL",
  "token": "$LM_STUDIO_TOKEN",
  "providerId": "lmstudio-auto",
  "showAll": false,
  "reasoningEffort": true,
  "presets": {
    "org/model-key": { "contextLength": 32768, "ttlSeconds": 600 }
  }
}
```

Omit `providerId` for the original ID. Set it to `lmstudio-auto` to **replace** that ID for old sessions, not to create a second copy. Model IDs remain the server’s `key`. Preset keys are exact model IDs, not display names. Presets only supply defaults in explicit load dialogs.

Multiple servers:

```json
{
  "urls": [
    { "name": "desktop", "url": "http://127.0.0.1:1234" },
    { "name": "mac", "url": "$MAC_URL", "token": "$MAC_TOKEN", "showAll": true }
  ]
}
```

- A nonempty `urls` takes precedence over `url`. The example registers `lmstudio/desktop` and `lmstudio/mac`. One entry can opt into `providerId: "lmstudio-auto"`. For duplicate IDs the last valid entry wins.
- `url` and `token` accept literals or `$ENV_NAME` references. Omit `token` for servers without authentication. Unresolved references skip the endpoint. Tokens go to the corresponding server as Bearer credentials for discovery, management and chat. Use HTTPS for remote servers. Native requests do not follow redirects.
- `showAll` and `reasoningEffort` can be set globally or per endpoint. In multi-server mode put `presets` and `token` on each applicable entry.

## Discovery and model limits

The provider sends only [`GET /api/v1/models`](https://lmstudio.ai/docs/developer/rest/list) to configured endpoints. It checks them in parallel at startup and once per agent run, after the first assistant message so a JIT load can update the context. Discovery times out after two seconds per server. Unreachable or removed providers drop out of the catalog; the next successful refresh restores reachable ones. If Pi starts offline, use `/lmstudio-refresh` or `/lms` after the server comes up. There is no network scan or polling timer.

Only LLMs are registered. By default, only `capabilities.trained_for_tool_use: false` excludes an LLM. Missing tool metadata does **not** exclude it. `showAll: true` includes LLMs that report no tool support. `/lms` keeps all LLMs visible for management, but does not offer a session switch for filtered models. Tool metadata is not a guarantee of tool-call quality.

Loaded models come first in discovery and `/lms`; Pi can sort its own `/model` list. Pi shows the model name, quantization if available, and `[loaded]` or `[unloaded]` as of the last refresh. `/lms` also shows instance counts, format, vision, tool support and context details when available. `ctx 32768/131072` means loaded window / model maximum. For multiple instances, the provider prefers the instance whose ID matches the model key, otherwise the first returned. Status shows every instance. Pi still sends the model key; a custom instance ID does not guarantee routing to that instance.

Before load the maximum is provisional. The provider uses the reported loaded context when available, otherwise the maximum, or 8192 if neither is valid. Its output ceiling is half that window, up to 32768 tokens. Pi can lower it further for input and safety margins. In particular, Pi 1.10.0 reserves at least 4096 context tokens, so very small loaded windows may leave almost no room for output. Choose a larger context when explicitly loading a model if needed.

## Thinking

The extension reads `capabilities.reasoning.allowed_options` and `default`, not the model name. `/lms` **Switch session** applies a supported server default after the switch; `/model` follows Pi’s normal selection rules. `/thinking` can then change the session level.

| Native options | Pi levels | Chat Completions `reasoning_effort` |
| --- | --- | --- |
| `off`, `on` | off, medium | `none`, `medium` |
| Two or more of `off`, `low`, `medium`, `high` | Only those offered | `none` for off; otherwise the same level |
| Fixed, missing or no usable choice | No adjustment | Omitted |

Never send `off` or `on` as a Chat Completions effort. The [native chat API](https://lmstudio.ai/docs/developer/rest/chat) uses `reasoning`, a different field. The [Chat Completions reference](https://lmstudio.ai/docs/developer/openai-compat/chat-completions) does not promise effort support on every build. The installed Bionic 1.2.6 request handler maps `none` to off and can fall back from graded effort to on for a binary control. Pi’s outgoing payload and streamed tool handling were tested with a mock transport, **not** live GGUF or MLX inference. An engine, template or older server can reject or ignore an effort.

If effort does not work, set `reasoningEffort: false` for that endpoint, refresh and reselect the model. This removes the control and omits the field; LM Studio decides how to reason. Fixed-on models can still reason even when Pi has no adjustable level. The extension does not retry with changed parameters, change the prompt or switch to native chat.

## `/lms` actions

Select an endpoint if more than one is configured. Choose a model for model actions, or scroll to the endpoint actions. Escape cancels a dialog. Opening the picker performs discovery only.

- **Status / Refresh**: inspect loaded instances, contexts, reasoning metadata and reported file size, or refresh all endpoints. Disk size is not a RAM estimate.
- **Load**: enter a context length or leave it blank for the preset or server default. Confirm to call [`POST /api/v1/models/load`](https://lmstudio.ai/docs/developer/rest/load). This does not switch Pi. There is no resize, forced reload or replacement action. Already loaded models must be managed separately.
- **Unload instance**: choose a specific ID and confirm [`POST /api/v1/models/unload`](https://lmstudio.ai/docs/developer/rest/unload). This can interrupt other clients. The extension rechecks the instance before sending the request, but the API has no ownership lock. A timeout does not mean an operation stopped. Check status before retrying.
- **Download**: enter a catalog ID (`owner/model`) or exact Hugging Face repository URL. Only HF URLs accept an optional quantization. Confirm the destination before [starting the job](https://lmstudio.ai/docs/developer/rest/download). Copy its job ID into **Download status** to [check progress](https://lmstudio.ai/docs/developer/rest/download-status). Refresh after completion. No automatic download, polling or load follows a selection.
- **Search Hugging Face**: explicitly sends the query and GGUF or MLX filter to the public HF Models API without LM Studio credentials. Select a result to open the same download confirmation. Results are not a compatibility guarantee.

### Local `lms` fallbacks

Only root `http://127.0.0.1:<port>` and `http://localhost:<port>` endpoints offer these actions. Use these addresses only for the local app, **not** a forwarded remote port. `lms` controls the local app, not an arbitrary REST URL. HTTPS and proxied paths are treated as remote. There is no shell, automatic CLI retry or `--yes`.

- **Estimate memory** runs `lms load <key> --estimate-only` with the selected context. Estimates depend on runtime and hardware.
- **Load with idle TTL** is separate from ordinary load. Confirm a positive number of seconds to run `lms load <key> --ttl <seconds>`. A preset TTL never enables itself. LM Studio owns the timer; Pi never unloads on idle, switch or shutdown. Native v1 load does not document a TTL field.
- **Start server** appears after connection refusal, not for authentication errors. Confirmation starts `lms server start --bind 127.0.0.1 --port <port>`. No server stop or restart action is provided.

Check `lms load --help` and `lms server start --help` on your installation. CLI options were checked against Windows `lms` commit `f2451dc`. Commands are asynchronous with closed stdin. If a version requires interactive selection, use LM Studio directly instead of forcing the first match.

## Development and verification

`extensions/pi-lmstudio/provider.ts` owns configuration, discovery, mapping and `/lmstudio-refresh`. `controls.ts` owns `/lms` and the CLI. `index.ts` wires them together; omit the controls import and registration for a provider-only change.

Run `npm test` with Node 22.18+ or 24+. The tests use Node’s built-in TypeScript support and mocks. To include the optional real Pi adapter test, set `PI_AI_DIST` to the installed `@earendil-works/pi-ai/dist` directory containing `api/openai-completions.js`, then run `npm test` again. No running server is required.

Manual checks on a **disposable** endpoint:

1. Start Pi with the command above. Compare `/lms` status and `/model` with LM Studio’s model list. Check offline recovery with `/lmstudio-refresh`.
2. Select a model with **Switch session**. Check `/thinking` against the reported options. On both GGUF and MLX, verify the request in server logs, compare actual reasoning behavior and try a harmless tool call. Verify the fallback with `reasoningEffort: false`.
3. If you want to test lifecycle changes, load an unused model at a chosen context, refresh, then cancel an unload before confirming one for that exact test instance. Check that other instances remain untouched. Test TTL and downloads only if you intend those changes.

License: MIT.
