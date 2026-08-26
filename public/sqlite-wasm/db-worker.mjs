// Web Worker that owns the OPFS SQLite database. OPFS `createSyncAccessHandle`
// (which the SAHPool VFS needs) is only available in a Worker, not the main
// thread — so all SQLite lives here and the page talks to it over postMessage.
// Served from /public and co-located with index.mjs + sqlite3.wasm so the ESM
// resolves its own wasm relative to this directory.

import sqlite3InitModule from "./index.mjs";

const DB_FILE = "/chat-messages.sqlite3";

// --- the cross-tab lease -----------------------------------------------------
//
// The SAHPool VFS holds EXCLUSIVE OPFS access handles, so only one worker in the
// origin can have the pool open at a time. Owning it forever is what made a
// duplicated tab useless: its `installOpfsSAHPoolVfs` threw
// NoModificationAllowedError ("Access Handles cannot be created if there is
// another open Access Handle") and every read after that degraded to empty, so
// the conversation simply showed no messages.
//
// SQLite 3.53 can give the handles back (`pauseVfs`), so a tab no longer owns the
// pool — it LEASES it: take a cross-tab Web Lock, unpause the pool and open the
// DB, run whatever work has arrived, then close the DB, pause the pool and drop
// the lock once it has been idle for a moment. Both tabs work; whichever is
// active holds the DB and the other waits its turn.
//
// The lease covers a BURST rather than a statement, because taking it costs a
// lock round trip plus reopening every access handle — per-statement hand-off
// would make loading a conversation pathological. IDLE_MS is that trade written
// down: how long a tab keeps the DB after its last op, and therefore how long a
// sibling waits to get it.
//
// Two things here are load-bearing rather than tidiness:
//   * `pauseVfs()` throws SQLITE_MISUSE while any file is open, so the DB must be
//     closed FIRST.
//   * a lease that fails must still drop the lock, or a sibling tab waits forever
//     on a tab that owns nothing.
const LOCK_NAME = "opfs-chat-db";
const IDLE_MS = 500;

let sqlite3 = null;
let poolUtil = null; // kept so we can exportFile() a real .sqlite3 for inspection
let db = null; // open only while the lease is held
let migrated = false; // schema work is per worker, not per lease
let releaseLock = null;
let idleTimer = null;

/** Take the cross-tab lock, resolving with the function that gives it back. */
function takeLock() {
  const locks = self.navigator?.locks;
  // Pre-Web-Locks worker (Safari < 15.4): behave as this file always did — the
  // first tab takes the handles and keeps them, and a second tab fails to
  // install rather than waiting for a hand-off that can't be coordinated.
  if (!locks) return Promise.resolve(() => {});
  return new Promise((granted, fail) => {
    // The callback's promise is the hold: the lock is ours until we resolve it,
    // which is what lets a lease outlive the request that took it. Waiting is
    // deliberately unbounded — the alternative is failing a write, and a tab that
    // closes or crashes drops its locks automatically, so the queue always drains.
    locks
      .request(LOCK_NAME, () => new Promise((release) => granted(release)))
      .catch(fail);
  });
}

/** Ensure the DB is open under a held lock, extending the lease if it already is. */
async function lease() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (db) return db;
  releaseLock = await takeLock();
  try {
    sqlite3 ??= await sqlite3InitModule();
    if (!poolUtil) {
      poolUtil = await sqlite3.installOpfsSAHPoolVfs({ name: "opfs-chat" });
    } else if (poolUtil.isPaused()) {
      await poolUtil.unpauseVfs();
    }
    db = new poolUtil.OpfsSAHPoolDb(DB_FILE);
    if (!migrated) {
      // Fresh installs get the current schema (group_id) directly; on an existing
      // install this is a no-op (the table already exists, possibly with the old
      // channel_id column) and migrate() brings it up to date.
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id         TEXT PRIMARY KEY,
          group_id   TEXT NOT NULL,
          conv_id    TEXT,
          parent_id  TEXT,
          data       TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_conv    ON messages(conv_id, id);
        CREATE INDEX IF NOT EXISTS idx_parent  ON messages(parent_id, id);
      `);
      migrate(db);
      migrated = true;
    }
    return db;
  } catch (err) {
    endLease();
    throw err;
  }
}

/** Close the DB, hand the OPFS handles back, and release the lock. */
function endLease() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  try {
    db?.close();
  } catch {
    // A DB we can't close cleanly still must not keep the lock.
  }
  db = null;
  try {
    if (poolUtil && !poolUtil.isPaused()) poolUtil.pauseVfs();
  } catch {
    // Same: pausing is what lets a sibling in, but failing to pause must not
    // strand the lock — the sibling's own install will report the real problem.
  }
  const release = releaseLock;
  releaseLock = null;
  release?.();
}

/** Give up the lease once nothing has used it for IDLE_MS. */
function scheduleEndOfLease() {
  if (!db) return; // never leased, or already given back
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(endLease, IDLE_MS);
}

/**
 * One op at a time, in arrival order.
 *
 * Not a performance choice: ops used to run concurrently against a DB that was
 * open forever, and now a lease can end between them. Serializing is what keeps
 * an op from landing on a closed DB while a sibling holds the pool.
 */
let chain = Promise.resolve();
function serialized(fn) {
  const next = chain.then(fn, fn);
  chain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// (Re)create the FTS5 index and its sync triggers. Idempotent (IF NOT EXISTS),
// so it's safe to call on every open once the schema is current.
//
// Full-text search over decrypted message bodies (on-device only — the server
// never has plaintext). A standalone FTS5 table kept in sync by triggers: the
// indexed text is extracted from the JSON `data` column with json_extract, so
// EVERY write path (putMessage/patchMessage/importMessages/removeGroup/…)
// stays indexed automatically without touching the RPC layer. `text` is the
// message plaintext (present even for rich messages) plus any attachment name.
// msg_id/group_id/parent_id ride along UNINDEXED so a hit maps back to a row.
function ensureFts(db) {
  const insText =
    "coalesce(json_extract(new.data,'$.text'),'') || ' ' || coalesce(json_extract(new.data,'$.attachment.name'),'')";
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text,
      msg_id UNINDEXED,
      group_id UNINDEXED,
      parent_id UNINDEXED,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text, msg_id, group_id, parent_id)
      VALUES (new.rowid, ${insText}, new.id, new.group_id, new.parent_id);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.rowid;
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.rowid;
      INSERT INTO messages_fts(rowid, text, msg_id, group_id, parent_id)
      VALUES (new.rowid, ${insText}, new.id, new.group_id, new.parent_id);
    END;
  `);
}

// Schema migrations, gated by PRAGMA user_version so each runs once.
//   v1: initial FTS5 index (backfilled the pre-index rows).
//   v2: rename the on-device column channel_id -> group_id, to match the
//       app-layer + Postgres rename (2026-07). Forward-only: once a device is
//       at v2, an OLDER bundle that queries channel_id will not work against it.
function migrate(db) {
  const version = Number(db.selectValue("PRAGMA user_version") ?? 0);
  if (version >= 2) {
    // Up to date — just make sure the FTS objects exist (they persist in the
    // file, so this is a no-op in the common case).
    ensureFts(db);
    return;
  }
  // One transaction so the whole upgrade either fully applies or rolls back,
  // leaving the DB readable by the current bundle either way.
  db.transaction(() => {
    // Triggers reference the column being renamed; drop them (and the FTS
    // table) first so SQLite doesn't auto-rewrite them mid-migration.
    // ensureFts() recreates both against the new column name below.
    db.exec(`
      DROP TRIGGER IF EXISTS messages_ai;
      DROP TRIGGER IF EXISTS messages_ad;
      DROP TRIGGER IF EXISTS messages_au;
      DROP TABLE IF EXISTS messages_fts;
    `);
    const cols = db
      .selectObjects("PRAGMA table_info(messages)")
      .map((c) => c.name);
    if (cols.includes("channel_id") && !cols.includes("group_id")) {
      db.exec(`ALTER TABLE messages RENAME COLUMN channel_id TO group_id`);
    }
    db.exec(`
      DROP INDEX IF EXISTS idx_channel;
      CREATE INDEX IF NOT EXISTS idx_group ON messages(group_id);
    `);
    ensureFts(db);
    // FTS table was just dropped, so rebuild its content from every row.
    db.exec(
      `INSERT INTO messages_fts(rowid, text, msg_id, group_id, parent_id)
       SELECT rowid,
         coalesce(json_extract(data,'$.text'),'') || ' ' || coalesce(json_extract(data,'$.attachment.name'),''),
         id, group_id, parent_id
       FROM messages`,
    );
    db.exec(`PRAGMA user_version = 2`);
  });
}

self.onmessage = (e) => {
  const { id, op, sql, bind, items } = e.data;
  void serialized(async () => {
    try {
      const database = await lease();
      let result = null;
      if (op === "all") result = database.selectObjects(sql, bind);
      else if (op === "one") result = database.selectObject(sql, bind) ?? null;
      else if (op === "run") database.exec({ sql, bind });
      else if (op === "runBatch")
        database.transaction(() => {
          for (const it of items) database.exec({ sql: it.sql, bind: it.bind });
        });
      // Reads the pool's own file, so it needs the lease as much as any query.
      else if (op === "export") result = await poolUtil.exportFile(DB_FILE);
      else throw new Error("unknown op: " + op);
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
    } finally {
      scheduleEndOfLease();
    }
  });
};
