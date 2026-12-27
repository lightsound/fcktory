import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [solid()],
  // The root's check leaves this package out, for it is installed by itself; the rules are the
  // root's (../../vite.config.ts), under this package's own tsconfig.
  lint: {
    options: { typeAware: true, typeCheck: true },
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import"],
    rules: {
      "import/no-commonjs": "error",
      "typescript/no-require-imports": "error",
      "import/namespace": "off",
    },
    ignorePatterns: ["**/node_modules/**", "**/dist/**"],
  },
  server: {
    host: "127.0.0.1",
    port: 4571,
    fs: { allow: ["../.."] },
    proxy: {
      "/runs": "http://127.0.0.1:4570",
      "/events": "http://127.0.0.1:4570",
      "/api": "http://127.0.0.1:4570",
      "/login": "http://127.0.0.1:4570",
      "/logout": "http://127.0.0.1:4570",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      output: {
        codeSplitting: false,
        entryFileNames: "app.js",
        assetFileNames: "app.[ext]",
      },
    },
  },
});
