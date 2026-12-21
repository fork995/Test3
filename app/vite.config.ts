import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  build: { sourcemap: false, target: "safari15.4" },
  plugins: [{
    name: "test3-stay-asset",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "stay/DeepStay.txt",
        source: readFileSync(new URL("../stay/DeepStay.txt", import.meta.url)) });
    },
  }],
});
