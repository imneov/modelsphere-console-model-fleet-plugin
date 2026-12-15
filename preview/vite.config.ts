import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

const require = createRequire(import.meta.url);

// Linked @modelsphere/ui sources import tokens/colors.cjs directly, which Vite
// dev serves raw over /@fs without CJS-to-ESM named export conversion.
function serveLinkedCjsAsEsm(): Plugin {
  return {
    name: "serve-linked-cjs-as-esm",
    apply: "serve",
    load(id) {
      const cleanId = id.split("?", 1)[0];
      if (!cleanId.endsWith("/tokens/colors.cjs")) return;
      const mod = require(cleanId) as Record<string, unknown>;
      const exports = Object.entries(mod).map(
        ([key, value]) => `export const ${key} = ${JSON.stringify(value)};`,
      );
      return `${exports.join("\n")}\nexport default ${JSON.stringify(mod)};\n`;
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [serveLinkedCjsAsEsm(), tailwindcss()],
  resolve: {
    alias: [
      { find: /^@swiss\/lib\/host$/, replacement: fileURLToPath(new URL("../src/swiss/lib/host/console.ts", import.meta.url)) },
      { find: "@swiss/components/ui", replacement: fileURLToPath(new URL("../src/swiss/components/ui/rise", import.meta.url)) },
      { find: "@swiss", replacement: fileURLToPath(new URL("../src/swiss", import.meta.url)) },
      { find: "@inferences", replacement: fileURLToPath(new URL("../src/inferences", import.meta.url)) },
    ],
    dedupe: ["react", "react-dom", "react-router", "@tanstack/react-query"],
  },
});
