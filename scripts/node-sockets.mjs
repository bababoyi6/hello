import { registerHooks } from 'node:module';

let socketFixture;

export function useSocketFixture(fixture) {
  socketFixture = fixture;
}

export function connect(address, options) {
  if (socketFixture) return socketFixture(address, options);
  throw new Error('Use a synthetic TCP socket or workerd');
}

registerHooks({
  resolve(specifier, context, next) {
    return specifier === 'cloudflare:sockets' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
  },
});
