import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    server: "src/server.ts",
    blsSigner: "src/blsSigner.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  platform: "node",
  splitting: false,
  treeshake: true,
  external: ["@noble/curves", "@noble/hashes"],
});
