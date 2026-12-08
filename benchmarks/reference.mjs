import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const flag = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

export function reference(defaultRef, defaultFile) {
  const requestedRef = flag('against');
  const file = flag('against-file') ?? (requestedRef === undefined ? defaultFile : undefined);
  const ref = requestedRef ?? (file === undefined ? defaultRef : undefined);
  if (file !== undefined) {
    if (!file || ref !== undefined) throw new Error('Use one of --against or --against-file');
    const source = readFileSync(file, 'utf8');
    return { id: 'sha256:' + createHash('sha256').update(source).digest('hex'), source };
  }
  if (ref === undefined) return null;
  const id = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
    encoding: 'utf8',
  }).trim();
  return { id, source: execFileSync('git', ['show', id + ':telegram_webproxy.js'], { encoding: 'utf8' }) };
}
