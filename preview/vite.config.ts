import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [tailwindcss()],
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
