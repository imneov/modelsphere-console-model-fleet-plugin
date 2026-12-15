import { readFile, writeFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { compile } from "tailwindcss";

const require = createRequire(import.meta.url);
const presetId = "@modelsphere/ui/tailwind-preset";
const preset = require(presetId);
const frontend = new URL("../frontend/", import.meta.url);
const candidates = JSON.parse(await readFile(new URL("candidates.json", frontend), "utf8"));

const compiler = await compile(`
  @reference "tailwindcss/theme.css";
  @reference "@modelsphere/ui/base.css";
  @config "${presetId}";
  /* Namespace plugin utilities without changing the host's theme variables. */
  @custom-variant fleet (&);
  @layer utilities { @tailwind utilities; }
`, {
  async loadStylesheet(id, base) {
    const path = id.startsWith(".") ? resolve(base, id) : require.resolve(id);
    return { path, base: dirname(path), content: await readFile(path, "utf8") };
  },
  async loadModule(id) {
    const path = require.resolve(id);
    return { path, base: dirname(path), module: { presets: [{ ...preset, plugins: [] }] } };
  },
});

const css = compiler.build(candidates.filter((candidate) => candidate.startsWith("fleet:")));
const creationCss = await readFile(new URL("../src/creation.css", import.meta.url), "utf8");
await writeFile(new URL("inference-fleets.css", frontend), `${css}\n${creationCss}`);

// Only module-local styles belong here. Swiss standalone theme/preflight stays out.
const inferenceRoot = new URL("../src/inferences/", import.meta.url);
for (const file of (await readdir(inferenceRoot, { recursive: true })).filter((file) => file.endsWith(".css")).sort()) {
  const content = await readFile(new URL(file, inferenceRoot), "utf8");
  await writeFile(new URL(`inferences-${file.replaceAll("/", "-")}`, frontend), content);
}
