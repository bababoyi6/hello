import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { minify } from 'terser';
import { portalLinkActions } from '../src/admin-ui.js';
import { runBridge } from '../src/bridge.js';
import './node-sockets.mjs';

const root = new URL('../', import.meta.url);
const generated = new URL('telegram_webproxy.js', root);
const releaseProfile = 'selective-local';
const profile = process.argv.find(arg => arg.startsWith('--profile='))?.slice(10) ??
  (process.argv.includes('--mangle-worker-names') ? 'full' : releaseProfile);
assert.ok(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'full', releaseProfile].includes(profile), 'Unknown release profile');
const output = profile === releaseProfile || process.argv.includes('--mangle-worker-names') ?
  'dist/release/telegram_webproxy.js' : `dist/release-candidates/${profile}.js`;
const oneLine = /[\r\n\u2028\u2029]/;
const license = 'SPDX-License-Identifier: GPL-3.0-only';
const syntax = { ecmaVersion: 'latest', sourceType: 'module' };
const format = { comments: false, beautify: false, inline_script: true, quote_style: 1 };
const browserCompress = { defaults: false, dead_code: true, unused: true, passes: 1 };
const experimentalTools = createRequire(new URL('experiments/minifiers/package.json', root));

// Escape line terminators in untagged templates using their cooked value. This
// preserves the resulting HTML and CSS, including the newlines in the response.
function flattenTemplates(code, sourceType) {
  const edits = [];
  const visit = (node, parent) => {
    if (node.type === 'TemplateLiteral' && parent?.type !== 'TaggedTemplateExpression') {
      for (const { start, end, value } of node.quasis) {
        if (!oneLine.test(code.slice(start, end))) continue;
        assert.equal(typeof value.cooked, 'string');
        const escaped = JSON.stringify(value.cooked).slice(1, -1)
          .replace(/`|\$\{/g, '\\$&').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
        edits.push({ start, end, escaped });
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item, node);
      } else if (child?.type) visit(child, node);
    }
  };
  visit(parse(code, { ...syntax, sourceType }));
  for (const { start, end, escaped } of edits.sort((a, b) => b.start - a.start)) {
    code = code.slice(0, start) + escaped + code.slice(end);
  }
  assert.ok(code.length && !oneLine.test(code), 'Output contains a physical line break');
  return code;
}

async function browserSource(fn) {
  const { code } = await minify('const entry=(' + fn.toString() + ');', {
    compress: browserCompress, mangle: true, format,
  });
  const script = flattenTemplates(code, 'script');
  const body = parse(script, { ...syntax, sourceType: 'script' }).body;
  assert.equal(body.length, 1);
  const [entry] = body[0].declarations;
  assert.equal(entry.id.name, 'entry');
  assert.equal(entry.init.type, 'FunctionExpression');
  const source = script.slice(entry.init.start, entry.init.end);
  assert.doesNotMatch(source, /<\/script/i);
  return source;
}

function verifyModule(source) {
  const module = parse(source, { ...syntax, onComment: () => assert.fail('Unexpected release comment') });
  assert.equal(module.body[0].directive, license);
  const imports = module.body.filter(node => node.type === 'ImportDeclaration');
  assert.deepEqual(imports.map(node => [node.source.value, node.specifiers.map(spec => spec.imported?.name)]),
    [['cloudflare:sockets', ['connect']]]);
  const bindings = module.body.flatMap(node => node.type === 'VariableDeclaration' ? node.declarations : []);
  // esbuild can rename the empty legacy binding. The exact source invariant
  // is still checked before every compiler sees it.
  if (profile !== 'v3') assert.equal(bindings.find(node => node.id.name === 'dashboardSeed')?.init.value, '');
  assert.doesNotMatch(source, /\b(?:eval|Function)\s*\(|\bimport\s*\(/);
  execFileSync(process.execPath, ['--check', '--input-type=module'], { input: source });
}

execFileSync(process.execPath, [fileURLToPath(new URL('scripts/build-source.mjs', root)), '--check']);
let source = readFileSync(generated, 'utf8').replaceAll('\r\n', '\n');
assert.match(source, /^const dashboardSeed = '';$/m);
assert.match(source, /^  const value = env\.p;$/m);
for (const [binding, fn] of [['bridgeSource', runBridge], ['portalLinkSource', portalLinkActions]]) {
  const declaration = `const ${binding} = ${fn.name}.toString();`;
  assert.equal(source.split(declaration).length, 2);
  const script = await browserSource(fn);
  source = source.replace(declaration, () => `const ${binding} = ${JSON.stringify(script)};`);
}
// Both helpers are now embedded as independently compiled script literals.
const helpers = new Set([runBridge.name, portalLinkActions.name]);
const declarations = parse(source, syntax).body.filter(node =>
  node.type === 'FunctionDeclaration' && helpers.has(node.id.name));
assert.equal(declarations.length, helpers.size);
for (const { start, end } of declarations.toReversed()) source = source.slice(0, start) + source.slice(end);

const reserved = ['dashboardSeed', 'ProxySeedStore'];
const hot = new Set(['Lane', 'Queue', 'TCPPeer', 'PacketAssembly', 'createCTR', 'advanceCounter',
  'encodeFrame', 'encodeDataBatch', 'writeFrame', 'visitFrames', 'packetSize', 'binary', 'view']);
const selectiveLocal = profile === 'selective-local';
const hotDeclarations = code => parse(code, syntax).body
  .flatMap(node => node.declarations ?? [node]).filter(node => hot.has(node.id?.name));
if (profile === 'v2' || profile === 'v5') {
  // Reserving an identifier also preserves uses of the same spelling in
  // unrelated scopes. This errs on the side of limiting the transformation.
  const collect = node => {
    if (node.type === 'Identifier') reserved.push(node.name);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item?.type) collect(item);
      } else if (value?.type) collect(value);
    }
  };
  for (const node of hotDeclarations(source)) collect(node);
}

async function compileWorker() {
  if (profile === 'v3') {
    return experimentalTools('esbuild').transform(source, {
      format: 'esm', target: 'esnext', legalComments: 'none', charset: 'utf8',
      minifyWhitespace: true, minifyIdentifiers: true, keepNames: true,
    });
  }
  if (profile === 'v4') {
    return experimentalTools('@swc/core').minify(source, {
      module: true, compress: false, mangle: { reserved, keepClassNames: true, keepFnNames: true },
      format: { comments: false },
    });
  }
  const keepNames = profile !== 'full';
  return minify(source, {
    module: true, compress: profile === 'v5' ? { defaults: false, dead_code: true } : false,
    keep_fnames: keepNames, keep_classnames: keepNames,
    mangle: profile === 'v0' ? false : {
      reserved, ...((selectiveLocal || profile === 'v1') && { module: false, toplevel: false }),
    },
    format, sourceMap: false,
  });
}

const { code } = await compileWorker();
let workerCode = flattenTemplates(code.trim(), 'module');
if (selectiveLocal) {
  const plain = await minify(source, { module: true, compress: false, mangle: false, format });
  const plainCode = flattenTemplates(plain.code.trim(), 'module');
  const reference = hotDeclarations(plainCode);
  const renamed = hotDeclarations(workerCode);
  assert.equal(reference.length, hot.size, 'Transport declaration missing from the compiler check');
  assert.deepEqual(renamed.map(node => node.id.name), reference.map(node => node.id.name));
  // Local mangling leaves module bindings intact. Restore the original
  // formatted transport declarations without touching their callers.
  for (let i = renamed.length - 1; i >= 0; i--) {
    const { start, end } = renamed[i];
    const original = reference[i];
    workerCode = workerCode.slice(0, start) + plainCode.slice(original.start, original.end) + workerCode.slice(end);
  }
}
const minified = JSON.stringify(license) + ';' + workerCode;
verifyModule(minified);
const original = await import(generated);
const release = await import('data:text/javascript;base64,' + Buffer.from(minified).toString('base64'));
assert.deepEqual(Object.keys(release), Object.keys(original));
assert.equal(typeof release.default.fetch, 'function');
assert.equal(release.ProxySeedStore.name, 'ProxySeedStore');
const welcomePage = async worker => {
  const response = await worker.fetch(new Request('https://release-test.example/'), {});
  assert.equal(response.status, 200);
  const body = await response.text();
  const nonce = /<style nonce="([A-Za-z0-9_-]+)">/.exec(body)?.[1];
  assert.ok(nonce);
  const csp = response.headers.get('Content-Security-Policy');
  assert.ok(csp.includes(`'nonce-${nonce}'`));
  return [body.replace(nonce, '{nonce}'), csp.replace(nonce, '{nonce}')];
};
assert.deepEqual(await welcomePage(release.default), await welcomePage(original.default));

const file = Buffer.from(minified);
const artifact = new URL(output, root);
const check = process.argv.find(arg => arg.startsWith('--check='));
if (check || process.argv.includes('--check')) {
  const expected = check ? check.slice('--check='.length) : new URL('release/telegram_webproxy.js', root);
  assert.deepEqual(file, readFileSync(expected), 'Worker differs from the requested build reference');
}
mkdirSync(new URL('.', artifact), { recursive: true });
writeFileSync(artifact, file);
assert.deepEqual(readFileSync(artifact), file);
console.log(`${createHash('sha256').update(file).digest('hex')}  ${output} (${file.length} bytes)`);
