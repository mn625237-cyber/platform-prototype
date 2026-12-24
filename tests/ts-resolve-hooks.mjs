/**
 * The server imports its siblings with the `.js` extension because that is what
 * the deployed ESM build resolves. Type stripping does not follow that mapping,
 * so a module with a real import could never be exercised by a test. This hook
 * closes the gap: a relative `./x.js` that has no `.js` file but has an `x.ts`
 * resolves to the TypeScript source instead.
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier.endsWith('.js') &&
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    context.parentURL
  ) {
    const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
    if (candidate.protocol === 'file:' && existsSync(fileURLToPath(candidate))) {
      return nextResolve(candidate.href, context)
    }
  }
  return nextResolve(specifier, context)
}
