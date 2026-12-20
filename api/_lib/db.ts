import { neon } from '@neondatabase/serverless'

export type Sql = ReturnType<typeof neon>

let cached: Sql | null = null

export function getSql(): Sql {
  if (cached) return cached
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not configured')
  cached = neon(url)
  return cached
}
