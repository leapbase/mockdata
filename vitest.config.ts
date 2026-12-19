import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { mockdataAliases } from "./vitest.aliases.ts";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  // Several files start real servers, threads and model stand-ins at once; the 5 s default is too tight on a busy machine.
  test: { testTimeout: 20_000, hookTimeout: 20_000, setupFiles: ["./vitest.setup.ts"],
    // The clinical harness uses node:test (run by `npm test` after vitest), not vitest.
    exclude: [...configDefaults.exclude, "examples/clinical-ai-eval/**"],
  },
  resolve: { alias: mockdataAliases(fileURLToPath(new URL(".", import.meta.url))) },
});
