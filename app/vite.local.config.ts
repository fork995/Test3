import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Two independent entry points. Only the normal Test3 entry has an external API.
export default defineConfig(({ mode }) => {
  const fixtures = mode === "fixtures";
  return {
    root: here(fixtures ? "./local/" : "./"),
    base: fixtures ? "/demo/" : "/",
    publicDir: false,
    define: {
      "import.meta.env.LOCAL_BUILD": "true",
      "import.meta.env.STAND_BUILD": String(fixtures),
      "import.meta.env.PUBLIC_BUILD": "false",
    },
    build: {
      outDir: here(fixtures ? "./dist-local/demo/" : "./dist-local/"),
      emptyOutDir: true,
      sourcemap: false,
      target: "safari15.4",
    },
  };
});
