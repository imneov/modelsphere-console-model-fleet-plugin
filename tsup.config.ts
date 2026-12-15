import { definePluginConfig } from "@modelsphere/plugin-sdk/build";
import { resolve } from "node:path";

export default definePluginConfig({
  name: "inference-fleets",
  entry: "src/runtime.tsx",
  outDir: "frontend",
  cssSource: "src",
  tsup: {
    clean: true,
    minify: true,
    metafile: true,
    // build-styles emits each module stylesheet once, without global theme CSS.
    loader: { ".css": "empty" },
    // Keep the preset's React/ReactDOM shims; Swiss uses the Console adapters.
    esbuildPlugins: [{
      name: "swiss-console-adapters",
      setup(build) {
        build.onResolve({ filter: /^@swiss\/lib\/host$/ }, () => ({ path: resolve("src/swiss/lib/host/console.ts") }));
      },
    }],
  },
});
