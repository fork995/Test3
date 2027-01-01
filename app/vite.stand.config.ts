import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("./stand/", import.meta.url)),
  base: "/",
  publicDir: false,
  define: { "import.meta.env.STAND_BUILD": "true" },
  build: {
    outDir: fileURLToPath(new URL("./dist-stand/", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    target: "safari15.4",
  },
});
