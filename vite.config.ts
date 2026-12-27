import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    ignorePatterns: ["docs/**", "pnpm-lock.yaml"],
  },
  lint: {
    options: { typeAware: true, typeCheck: true },
    // Naming one plugin drops the default ones, so they are named too.
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import"],
    // No CommonJS: its exports are made as it runs, and no check reads them with certainty (#33).
    rules: {
      "import/no-commonjs": "error",
      "typescript/no-require-imports": "error",
      "import/namespace": "off",
    },
    ignorePatterns: ["**/node_modules/**", "**/dist/**", "**/.mutator/**", "packages/ui/**"],
  },
  test: {
    include: ["test/**/*.test.ts"],
    // A healthy test ends in well under a second or two; these limits only cut a hang. They
    // leave room for mutator's instrumented dry run on a loaded machine (load 10 to 40),
    // where the 5 s default failed healthy engine tests. Real-time cuts inside tests stay
    // below them (test/support/harness.ts, simulate.oracle).
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
