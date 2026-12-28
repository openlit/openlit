/**
 * Lets instrumentations see ES modules.
 *
 * `require()` can be patched from anywhere. `import` needs a hook in Node's module
 * loader, and only sees what is imported after it is in place. That is why apps made
 * of ES modules should start with `node --import openlit/register`.
 */
import { createRequire, register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { diag } from '@opentelemetry/api';

/** What the instrumentations load. Hooks only hear from their own copy of a package. */
const owner = require.resolve('@opentelemetry/instrumentation');
let hooked = false;

export function hookImports(libraries: (string | RegExp)[]): void {
  if (hooked) return;
  hooked = true;
  // Others may have hooked the loader already, such as OpenTelemetry's own.
  if (/import-in-the-middle|instrumentation\/hook\.mjs/.test(startOptions())) return;
  try {
    const hooks = createRequire(owner)('import-in-the-middle/register-hooks.mjs');
    // Only the libraries we know: everything else loads as if we were not here.
    const options = { include: libraries };
    if (hooks.supportsSyncHooks()) hooks.register(options);
    else register('import-in-the-middle/hook.mjs', pathToFileURL(owner), { data: options });
  } catch (error) {
    diag.warn('openlit: only libraries loaded with require() can be recorded', error);
  }
}

/** See files loaded with `require()`, each given as its package and path, like `pkg/lib/file`. */
export function hookRequire(files: string[], onLoad: (exports: any) => any): void {
  const { Hook } = createRequire(owner)('require-in-the-middle');
  new Hook(files, { internals: true }, onLoad);
}

function startOptions(): string {
  return `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS ?? ''}`;
}
