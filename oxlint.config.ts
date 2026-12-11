import { styleConfig } from "@genji-ball-team/style/oxlint";

// `.wrangler/` is wrangler's local state and dry-run bundles.
const config = styleConfig({ root: import.meta.dirname, ignores: [".wrangler/"] });

// node:test's `test()` returns a promise that the runner itself awaits, so a test file's top-level
// `test(...)` calls aren't floating. Until @genji-ball-team/style knows node:test, its calls are
// allowed here (typescript-eslint's `allowForKnownSafeCalls`).
config.overrides.push({
  files: ["test/**"],
  rules: {
    "typescript/no-floating-promises": [
      "error",
      {
        allowForKnownSafeCalls: [
          { from: "package", package: "node:test", name: ["test", "it", "describe", "suite"] },
        ],
      },
    ],
  },
});

export default config;
