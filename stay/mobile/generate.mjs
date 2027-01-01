import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { rollup } from '../../app/node_modules/rollup/dist/es/rollup.js';
const source = new URL('DeepStay.source.js', import.meta.url);
const text = await readFile(source, 'utf8');
const metadata = text.match(/^\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
if (!metadata) throw Error('Userscript metadata missing');
const bundle = await rollup({ input: fileURLToPath(source), onwarn(warning, warn) { if (warning.code === 'UNRESOLVED_IMPORT') throw Error(warning.message); warn(warning); } });
try {
  const { output } = await bundle.generate({ format: 'iife', banner: metadata[0] });
  // Keep the release hash stable across Windows and Unix checkouts.
  const generated = output[0].code.replace(/\r\n/g, '\n');
  for (const name of ['DeepStay.txt', 'DeepStay.user.js']) await writeFile(new URL(name, import.meta.url), generated, 'utf8');
} finally { await bundle.close(); }
