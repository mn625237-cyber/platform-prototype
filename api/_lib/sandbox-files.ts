/**
 * Writing a secret into the sandbox at the mode it must have, and proving the
 * mode afterwards instead of assuming it.
 *
 * The channel is a narrow shape rather than the SDK's full `FileSystem` so it can
 * be exercised without a live sandbox, but it is deliberately *narrower in
 * behaviour than the SDK is generous*: it requires a write call that accepts a
 * `mode`. The route binds the installed `Sandbox` to this type, so
 * `npm run typecheck:api` fails if a future version stops accepting a mode — the
 * assumption is checked at build time instead of being hoped for at runtime.
 *
 * The only import is a type, so the module stays free of runtime dependencies and
 * the test runner can exercise it directly.
 */

import type { Sandbox } from '@vercel/sandbox'

/**
 * The mode the SDK's own write descriptor carries. `Pick` stops compiling the day
 * `SandboxFileWrite` loses `mode`, so `npm run typecheck:api` enforces the
 * assumption instead of a comment hoping for it.
 */
type SdkWriteDescriptor = Parameters<Sandbox['writeFiles']>[0][number]
export type SdkWriteMode = Pick<SdkWriteDescriptor, 'mode'>['mode']

export type SecureFileWrite = { path: string; content: string; mode: NonNullable<SdkWriteMode> }

export type SecureFileChannel = {
  /**
   * Creates or replaces a file with `mode` applied by the write itself. Declared as
   * a property rather than a method on purpose: property-style function types are
   * checked contravariantly, so the route's assignment only compiles while the SDK
   * accepts the `mode` this type requires.
   */
  writeFiles: (files: SecureFileWrite[]) => Promise<void>
  fs: {
    chmod: (path: string, mode: number) => Promise<void>
    stat: (path: string) => Promise<{ mode: number }>
  }
}

/**
 * The bits of a POSIX mode that describe permissions; the rest is file type.
 */
const PERMISSION_BITS = 0o777

/**
 * Writes `content` at `mode` and returns the mode the sandbox reports back.
 *
 * `ok` is only true when the observed mode equals the requested one, so a channel
 * that quietly ignores permissions ends in a refusal rather than a clone. A
 * `chmod` failure is not fatal on its own — `stat` decides — but an unreadable
 * `stat` is: an unverified mode is reported as unknown, never as correct.
 */
export async function secureWrite(
  channel: SecureFileChannel,
  path: string,
  content: string,
  mode: number,
): Promise<{ ok: boolean; mode: number | null }> {
  try {
    await channel.writeFiles([{ path, content, mode }])
  } catch {
    return { ok: false, mode: null }
  }

  try {
    await channel.fs.chmod(path, mode)
  } catch {
    // Belt and braces: the write should already have applied the mode.
  }

  try {
    const observed = (await channel.fs.stat(path)).mode & PERMISSION_BITS
    return { ok: observed === mode, mode: observed }
  } catch {
    return { ok: false, mode: null }
  }
}
