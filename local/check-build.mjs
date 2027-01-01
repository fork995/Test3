import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve("dist-local");
for (const [dir, demo] of [[root, false], [resolve(root, "demo"), true]]) {
  const html = await readFile(resolve(dir, "index.html"), "utf8");
  const files = await readdir(resolve(dir, "assets"));
  const scripts = await Promise.all(files.filter(f => f.endsWith(".js"))
    .map(f => readFile(resolve(dir, "assets", f), "utf8")));
  const content = [html, ...scripts].join("\n");
  if (!scripts.length || /\/api\/stand\/|\/api\/invite\/|DeepStay\.txt/u.test(content))
    throw Error("Unexpected entry or invitation code in local build");
  if (demo) {
    if (!content.includes("/fixtures/") || !html.includes("connect-src 'self';") ||
        /backend\.clevervet\.tech|auth0\.com|vetbackend\.space|storage\.yandexcloud\.net|stay:auth/iu.test(content))
      throw Error("Practice build is not isolated");
  } else if (content.includes("/fixtures/") || !scripts.join("").includes("https://backend.clevervet.tech"))
    throw Error("Incorrect Test3 transport");
  else if (/Bearer JWT|Вставьте токен доступа|Войти с токеном из буфера/.test(content))
    throw Error("Manual login form in the local client");
}
console.log("Verified separate CleverVet and practice transports");
