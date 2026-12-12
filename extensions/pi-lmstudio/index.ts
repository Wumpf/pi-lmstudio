import { VERSION, type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { createProvider } from "./provider.ts";
import { registerControls } from "./controls.ts";

export default async function (pi: ExtensionAPI) {
  const refresh = createProvider(pi);
  await refresh();
  registerControls(pi, refresh, VERSION);
}
