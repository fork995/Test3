import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "dist-stand");
const files = await readdir(dist, { recursive: true, withFileTypes: true });
const prohibited = /DeepStay|stay:auth|backend\.clevervet\.tech|vetbackend\.space|storage\.yandexcloud\.net|\/api\/auth\/session|openid\/|connect\.clevervet/iu;
for (const file of files) {
  if (file.isDirectory()) continue;
  const path = resolve(file.parentPath ?? file.path, file.name);
  if (!/\.(?:html|css|js|svg)$/i.test(file.name)) throw Error(`Unexpected stand asset ${file.name}`);
  const content = await readFile(path, "utf8");
  if (prohibited.test(content)) throw Error(`Production integration in ${file.name}: ${content.match(prohibited)[0]}`);
}
console.log("Stand assets checked for production transports and Stay");
