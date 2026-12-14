import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workerPath = new URL('../telegram_webproxy.js', import.meta.url);
const localImports = /^import \{[^\n]+\} from '\.\/([a-z-]+\.js)';\n/gm;
const modules = new Set();
let source = read('../src/worker.js').replace(localImports, (_, file) => {
  modules.add(file);
  return '';
});
// Keep the generated Worker readable and preserve the function source used
// in Bridge HTML. Only explicit inlining positions in the Worker are expanded.
source = source.replace(/^\/\* @inline ([a-z-]+\.js) \*\/$/gm, (_, file) => {
  if (!modules.delete(file)) throw new Error('Unexpected module ' + file);
  return read('../src/' + file).replace(localImports, '').trim()
    .replace(/^export (?=(?:async )?(?:function|class|const) )/gm, '');
});
if (modules.size) throw new Error('Missing inlining position for ' + [...modules].join(', '));

if (process.argv[1] !== fileURLToPath(import.meta.url) || process.argv.includes('--check')) {
  if (read('../telegram_webproxy.js') !== source) throw new Error('Run npm run build:source to refresh telegram_webproxy.js');
} else {
  writeFileSync(workerPath, source);
}
