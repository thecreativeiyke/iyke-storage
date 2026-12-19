import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["worker/src/index.ts"],
  format: ["esm"],
  platform: "browser",
  target: "es2022",
  outDir: "worker/dist",
  clean: true,
  sourcemap: false,
  minify: false,
  splitting: false,
  outExtension: () => ({ js: ".mjs" }),
});
