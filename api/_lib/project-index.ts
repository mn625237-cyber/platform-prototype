/**
 * Postgres BIGINT arrives as a string from the Neon driver, while GitHub repo
 * ids are numbers, so every lookup has to compare both sides as strings.
 */
export function indexProjectRows<T extends { repo_id: string | number }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [String(row.repo_id), row]))
}

export function findProjectRow<T extends { repo_id: string | number }>(
  index: Map<string, T>,
  repoId: number,
): T | undefined {
  return index.get(String(repoId))
}
