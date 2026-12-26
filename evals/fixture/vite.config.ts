import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: { printWidth: 100, trailingComma: "none" },
  lint: {
    options: { typeAware: true, typeCheck: true },
    rules: { eqeqeq: "error", "no-unused-vars": "error", "no-var": "error" }
  },
  test: { include: ["tests/**/*.test.ts"] }
});
