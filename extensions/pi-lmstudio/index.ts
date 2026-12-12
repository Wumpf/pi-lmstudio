import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { createProvider } from "./provider.ts";

export default async function (pi: ExtensionAPI) {
  const refresh = createProvider(pi);
  await refresh();
}
