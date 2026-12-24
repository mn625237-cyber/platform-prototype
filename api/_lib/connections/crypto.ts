import crypto from 'node:crypto'

/**
 * Envelope encryption for provider credentials. AES-256-GCM with a version
 * prefix so a rotation is a re-encrypt, never a migration. The key is derived
 * from an operator secret that never leaves the environment.
 */
const VERSION = 'v1'
const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12

function keyFrom(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest()
}

/** Current secret first, then the retired one during a rotation. */
export function encryptionSecrets(env: Record<string, string | undefined>): string[] {
  const current = (env.CONNECTIONS_ENC_KEY ?? '').trim()
  if (current.length < 32) return []
  const previous = (env.CONNECTIONS_ENC_KEY_PREVIOUS ?? '').trim()
  return previous.length >= 32 && previous !== current ? [current, previous] : [current]
}

export function isEncryptionConfigured(env: Record<string, string | undefined>): boolean {
  return encryptionSecrets(env).length > 0
}

export function sealSecret(plaintext: string, secret: string): string {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv(ALGORITHM, keyFrom(secret), iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.')
}

/** Returns null for a wrong key, a tampered envelope or an unknown version. */
export function openSecret(envelope: string, secrets: readonly string[]): string | null {
  const parts = envelope.split('.')
  if (parts.length !== 4 || parts[0] !== VERSION) return null
  let iv: Buffer
  let tag: Buffer
  let ciphertext: Buffer
  try {
    iv = Buffer.from(parts[1], 'base64url')
    tag = Buffer.from(parts[2], 'base64url')
    ciphertext = Buffer.from(parts[3], 'base64url')
  } catch {
    return null
  }
  for (const secret of secrets) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, keyFrom(secret), iv)
      decipher.setAuthTag(tag)
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      return plaintext
    } catch {
      // next candidate
    }
  }
  return null
}

export function keyVersionOf(envelope: string): number {
  return envelope.startsWith(`${VERSION}.`) ? 1 : 0
}
