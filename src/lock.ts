// One engine per data folder. Without it nothing but the HTTP server's port stops a second engine,
// and a second engine appends a false "interrupted" end to a turn that is still running as it opens (`src/engine.ts`,
// `open`). The lock is SQLite's exclusive lock on `<data>/engine.lock`, through Node's built-in SQLite (Node 26.7 has no
// `flock`): it is taken synchronously, so it fits the engine's constructor and covers every host, and the kernel drops it
// when the process dies, so a crash leaves nothing stale.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** SQLite's "database is locked" (`SQLITE_BUSY`): the low byte of the extended result code Node sets as `errcode`. */
const BUSY = 5;

/**
 * Takes the data folder's lock, or throws at once when another process holds it. Returns the release. The connection is
 * the lock, and Node closes a connection that is garbage-collected (`src/node_sqlite.cc`: `MakeWeak()`, and
 * `sqlite3_close_v2` in the destructor), so the holder keeps the release for as long as it uses the folder.
 */
export function lockDataFolder(folder: string): () => void {
  const lock = new DatabaseSync(path.join(folder, 'engine.lock'));
  try {
    // In exclusive locking mode SQLite keeps the lock a transaction takes until the connection closes.
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  } catch (error) {
    lock.close();
    if ((Number((error as { errcode?: unknown }).errcode) & 0xff) === BUSY) {
      throw new Error(`Another Poly is using ${folder}. Quit it, or set POLY_DATA to another folder.`);
    }
    throw error;
  }
  return () => lock.close();
}
