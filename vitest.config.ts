import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    preserveSymlinks: true,
    alias: [
      { find: "react", replacement: resolve("node_modules/react") },
      { find: "react-dom", replacement: resolve("node_modules/react-dom") },
      { find: /^@swiss\/lib\/host$/, replacement: resolve("src/swiss/lib/host/console.ts") },
      { find: "@swiss/components/ui", replacement: resolve("src/swiss/components/ui/rise") },
      { find: "@swiss", replacement: resolve("src/swiss") },
      { find: "@inferences", replacement: resolve("src/inferences") },
    ],
    dedupe: ["react", "react-dom", "react-router", "@tanstack/react-query"],
  },
  test: {
    server: { deps: { inline: true } },
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/inferences/test-support/setup.ts"],
  },
});
