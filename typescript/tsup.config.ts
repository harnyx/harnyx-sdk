import { readFileSync } from "node:fs";
import { defineConfig } from "tsup";

// Preserve license notices for the schema validator bundled only in the CLI.
const notices = ["ajv", "fast-uri", "fast-deep-equal", "json-schema-traverse", "require-from-string"]
  .map((name) => {
    const file = name === "require-from-string" ? "license" : "LICENSE";
    return name + "\n" + readFileSync(`node_modules/${name}/${file}`, "utf8");
  }).join("\n");

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    target: "es2022",
    outExtension: ({ format }) => ({ js: format === "esm" ? ".mjs" : ".cjs" }),
  },
  {
    entry: ["src/cli.ts"],
    format: ["esm"],
    target: "node20",
    outExtension: () => ({ js: ".mjs" }),
    noExternal: [/.*/],
    minify: true,
    footer: { js: `/*\n${notices}\n*/` },
  },
]);
