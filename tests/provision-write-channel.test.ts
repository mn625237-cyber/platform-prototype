import assert from 'node:assert/strict'
import { test } from 'node:test'
import { secureWrite, type SecureFileChannel } from '../api/_lib/sandbox-files.ts'

const SECRET = 'gho_testtoken0123456789abcdefghij'
const PATH = '/tmp/pb-creds-abc123/token'

type Calls = {
  writes: Array<{ path: string; content: string; mode: number }>
  chmods: Array<{ path: string; mode: number }>
}

/**
 * A channel stand-in with no SDK and no sandbox: each hook is a plain function so
 * the failing modes below are real code paths, not mocks of the module.
 */
function channel(config: {
  writeFiles?: (files: Array<{ path: string; content: string; mode: number }>) => Promise<void>
  chmod?: (path: string, mode: number) => Promise<void>
  stat?: (path: string) => Promise<{ mode: number }>
}): { channel: SecureFileChannel; calls: Calls } {
  const calls: Calls = { writes: [], chmods: [] }
  return {
    calls,
    channel: {
      writeFiles: async (files) => {
        calls.writes.push(...files)
        return config.writeFiles ? config.writeFiles(files) : undefined
      },
      fs: {
        chmod: async (path, mode) => {
          calls.chmods.push({ path, mode })
          return config.chmod ? config.chmod(path, mode) : undefined
        },
        stat: async (path) => (config.stat ? config.stat(path) : { mode: 0o100600 }),
      },
    },
  }
}

test('the credential is written with its mode in the write call itself', async () => {
  const { channel: ch, calls } = channel({})
  const result = await secureWrite(ch, PATH, SECRET, 0o600)
  assert.deepEqual(result, { ok: true, mode: 0o600 })
  assert.deepEqual(calls.writes, [{ path: PATH, content: SECRET, mode: 0o600 }])
})

test('the file-type bits of a mode are not mistaken for permissions', async () => {
  const { channel: ch } = channel({ stat: async () => ({ mode: 0o100700 }) })
  const result = await secureWrite(ch, PATH, SECRET, 0o700)
  assert.deepEqual(result, { ok: true, mode: 0o700 })
})

test('a mode the channel ignores is reported, not assumed', async () => {
  const { channel: ch } = channel({ stat: async () => ({ mode: 0o644 }) })
  const result = await secureWrite(ch, PATH, SECRET, 0o600)
  assert.deepEqual(result, { ok: false, mode: 0o644 })
})

test('a write that fails reports an unknown mode', async () => {
  const { channel: ch } = channel({
    writeFiles: async () => {
      throw new Error('write rejected')
    },
  })
  assert.deepEqual(await secureWrite(ch, PATH, SECRET, 0o600), { ok: false, mode: null })
})

test('a chmod that fails does not fail a mode the stat proves', async () => {
  const { channel: ch } = channel({
    chmod: async () => {
      throw new Error('chmod not permitted')
    },
  })
  assert.deepEqual(await secureWrite(ch, PATH, SECRET, 0o600), { ok: true, mode: 0o600 })
})

test('an unreadable stat is unknown, never correct', async () => {
  const { channel: ch } = channel({
    stat: async () => {
      throw new Error('stat unavailable')
    },
  })
  assert.deepEqual(await secureWrite(ch, PATH, SECRET, 0o600), { ok: false, mode: null })
})
