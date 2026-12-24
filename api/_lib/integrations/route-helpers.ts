/**
 * Route wiring without hidden globals: the live dependencies are passed in, so a
 * test can drive the same handler over a recorded `sql` and a fake `fetch`.
 */

import { getSql } from '../db.js'
import type { SqlLike } from './store.js'
import type { EnvLike } from './secrets.js'
import type { FetchLike } from './verify.js'

export type RouteDeps = {
  readonly sql: () => SqlLike
  readonly now: () => Date
  readonly env: EnvLike
  readonly fetch: FetchLike
}

export function liveDeps(): RouteDeps {
  return {
    sql: () => getSql() as unknown as SqlLike,
    now: () => new Date(),
    env: process.env,
    fetch: (url, init) => fetch(url, init),
  }
}

/** Reads one path segment the way the rest of the API does: from the URL itself. */
export function pathParam(req: Request, pattern: RegExp): string | null {
  const match = pattern.exec(new URL(req.url).pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    // A broken percent-escape is a bad request, not a server error.
    return null
  }
}
