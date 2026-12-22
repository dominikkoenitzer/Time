import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  // Resolves the "@/" imports the app uses, so the route and components load.
  resolve: { tsconfigPaths: true },
  test: {
    // The browser specs under e2e run in Playwright.
    exclude: [...configDefaults.exclude, "e2e/**"],
  },
})
