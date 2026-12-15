import { defineConfig } from "vitest/config";
import base from "../vitest.config";

export default defineConfig({
  ...base,
  test: { include: ["preview/host.test.tsx"], setupFiles: [], environment: "happy-dom", server: { deps: { inline: true } } },
});
