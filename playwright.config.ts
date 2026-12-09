import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  use: {
    baseURL: "http://localhost:4317",
    viewport: { width: 1920, height: 1080 },
    launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
  },
  webServer: {
    command: "npm run build && npx vite preview --port 4317 --strictPort",
    url: "http://localhost:4317",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
