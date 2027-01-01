import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  define: { "import.meta.env.LOCAL_BUILD": "true", "import.meta.env.STAND_BUILD": "false", "import.meta.env.PUBLIC_BUILD": "true" },
  build: { outDir: "dist-mobile", sourcemap: false, target: "safari15.4" },
  plugins: [{
    name: "mobile-stay-assets",
    apply: "build",
    generateBundle() {
      const source = readFileSync(new URL("../stay/mobile/DeepStay.txt", import.meta.url));
      const userScript = readFileSync(new URL("../stay/mobile/DeepStay.user.js", import.meta.url));
      if (!source.equals(userScript)) throw new Error("DeepStay artifacts do not match");
      for (const name of ["DeepStay.txt", "DeepStay.user.js"])
        this.emitFile({ type: "asset", fileName: `stay/${name}`, source });
    },
  }],
});
