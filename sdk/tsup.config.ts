import { defineConfig } from "tsup";

export default defineConfig([
  // Browser-safe pure verification subpath — zero Node built-ins allowed.
  {
    entry: {
      verify: "src/verify.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    clean: true,
    sourcemap: true,
    target: "es2022",
    platform: "neutral",
    splitting: false,
    treeshake: true,
    outExtension({ format }) {
      return { js: format === "esm" ? ".js" : ".cjs" };
    },
  },
  // Full SDK & Node-capable subpaths.
  {
    entry: {
      index: "src/index.ts",
      errors: "src/errors.ts",
      validate: "src/validate.ts",
      "adapters/index": "src/adapters/index.ts",
      "adapters/x402": "src/adapters/x402.ts",
      "stores/index": "src/stores/index.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    clean: false,
    sourcemap: true,
    target: "es2022",
    platform: "node",
    splitting: false,
    treeshake: true,
    external: [
      "algosdk",
      "@algorandfoundation/algokit-utils",
      "@noble/curves",
      "falcon-1024",
      "ioredis",
      "pg",
      "stripe",
      "@x402/core",
      "@x402/avm",
    ],
    outExtension({ format }) {
      return { js: format === "esm" ? ".js" : ".cjs" };
    },
  },
]);
