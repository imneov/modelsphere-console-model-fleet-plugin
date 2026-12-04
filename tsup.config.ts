import { definePluginConfig } from "@modelsphere/plugin-sdk/build";

export default definePluginConfig({
  name: "inference-fleets",
  entry: "src/runtime.tsx",
  outDir: "frontend",
  cssSource: "src",
  tsup: { clean: true },
});
