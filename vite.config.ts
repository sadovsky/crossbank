import { defineConfig } from "vite";

// base "./" keeps the build portable: GitHub Pages subpath, file shares, or a desktop shell.
export default defineConfig({
  base: "./",
  build: { target: "es2022", sourcemap: true },
});
