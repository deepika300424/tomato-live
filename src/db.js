import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

// Extended SQLite result codes retain the primary code in the low byte.
export const isBusy = error => error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5

export function connect(path) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON')
  const cache = new Map()
  function sql(query) {
    if (!cache.has(query)) cache.set(query, db.prepare(query))
    return cache.get(query)
  }

  // Always acquire the writer lock before checking preconditions, including time.
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    sql, transaction, close: () => db.close(),
    migrate: () => db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
  }
}
