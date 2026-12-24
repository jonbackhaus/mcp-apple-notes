import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "../logger.js";

/**
 * Opens (creating if needed) the SQLite index database and applies the schema.
 *
 * Uses Node's built-in `node:sqlite` module so there is no native build step.
 */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  // Several servers and the CLI share this file: wait for a writer, don't fail.
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  // Overwrite removed text, such as that of a note since locked, in the file too.
  db.exec("PRAGMA secure_delete = ON;");
  applySchema(db);
  syncNoteTags(db);
  clearOldFreeSpace(db);
  return db;
}

/**
 * Move the write-ahead log into the database file and empty it. Until then text
 * that was removed can still be read from both. Returns false, after a warning,
 * if another connection kept it from finishing.
 */
export function truncateWal(db: DatabaseSync): boolean {
  const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as unknown as { busy: number };
  if (row.busy === 0) return true;
  logger.warn("The index is in use, so removed text may stay in its files until the next reindex");
  return false;
}

const FREE_SPACE_CLEARED_KEY = "free_space_cleared";

/**
 * Rebuild the file once per database, as versions without secure_delete left
 * removed text in its free space. Cleanup only: if it fails, the index still
 * opens, and the next open tries again.
 */
function clearOldFreeSpace(db: DatabaseSync): void {
  try {
    if (db.prepare("SELECT 1 FROM meta WHERE key = ?").get(FREE_SPACE_CLEARED_KEY)) return;
    db.exec("VACUUM");
    if (!truncateWal(db)) return;
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')").run(FREE_SPACE_CLEARED_KEY);
  } catch (err) {
    logger.warn("Could not clear old text from the index file; the next start tries again", {
      error: (err as Error).message,
    });
  }
}

function applySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id             TEXT PRIMARY KEY,
      title          TEXT NOT NULL DEFAULT '',
      text           TEXT NOT NULL DEFAULT '',
      folder         TEXT NOT NULL DEFAULT '',
      account        TEXT NOT NULL DEFAULT '',
      created_at     TEXT,
      modified_at    TEXT,
      tags           TEXT NOT NULL DEFAULT '[]',
      snippet        TEXT NOT NULL DEFAULT '',
      content_hash   TEXT NOT NULL DEFAULT '',
      embedding      BLOB,
      embedding_model TEXT,
      embedding_dims INTEGER,
      indexed_at     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_notes_modified ON notes(modified_at);
    CREATE INDEX IF NOT EXISTS idx_notes_created  ON notes(created_at);
    CREATE INDEX IF NOT EXISTS idx_notes_folder   ON notes(folder);
    CREATE INDEX IF NOT EXISTS idx_notes_account  ON notes(account);

    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Normalized (lowercased) tags for index-backed tag search. notes.tags
    -- JSON remains the read model.
    CREATE TABLE IF NOT EXISTS note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag     TEXT NOT NULL,
      PRIMARY KEY (note_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag);
  `);
}

const NOTE_TAGS_BACKFILL_KEY = "note_tags_backfilled";

export function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** Lowercase with JS semantics (SQLite LOWER is ASCII-only) and de-duplicate. */
export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.toLowerCase()))];
}

/**
 * Keep note_tags in step with notes.tags whoever writes the note, including
 * servers still running code that predates note_tags. Tags are copied as they
 * are: every version lowercases them before storing.
 */
const COPY_NEW_TAGS = `
  INSERT INTO note_tags (note_id, tag)
  SELECT DISTINCT NEW.id, value
  FROM json_each(CASE WHEN json_valid(NEW.tags) THEN NEW.tags ELSE '[]' END);`;
const NOTE_TAGS_TRIGGERS = `
  CREATE TRIGGER note_tags_after_insert AFTER INSERT ON notes BEGIN
    ${COPY_NEW_TAGS}
  END;
  CREATE TRIGGER note_tags_after_update AFTER UPDATE OF tags ON notes BEGIN
    DELETE FROM note_tags WHERE note_id = NEW.id;
    ${COPY_NEW_TAGS}
  END;`;

/**
 * Creates the note_tags triggers and rebuilds note_tags from notes.tags, once
 * per database. The rebuild covers databases that predate the table and rows
 * that went stale before the triggers existed. It all happens in one
 * transaction, so an interrupted run rolls back and is retried on the next open.
 */
function syncNoteTags(db: DatabaseSync): void {
  const isDone = () =>
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .get("note_tags_after_insert");
  // Fast path: no write lock when already set up, so opening never
  // contends with another process that is writing.
  if (isDone()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!isDone()) {
      db.exec(NOTE_TAGS_TRIGGERS);
      db.exec("DELETE FROM note_tags");
      const insert = db.prepare("INSERT INTO note_tags (note_id, tag) VALUES (?, ?)");
      const rows = db.prepare("SELECT id, tags FROM notes").all() as unknown as Array<{
        id: string;
        tags: string;
      }>;
      for (const row of rows) {
        for (const tag of normalizeTags(parseTags(row.tags))) insert.run(row.id, tag);
      }
      // Tells servers from before the triggers that they need not backfill.
      db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, '1')").run(
        NOTE_TAGS_BACKFILL_KEY,
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Serialize a Float32Array to a Buffer for BLOB storage. */
export function vectorToBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

/** Deserialize a BLOB (Uint8Array/Buffer) back into a Float32Array (copied). */
export function blobToVector(blob: Uint8Array): Float32Array {
  const out = new Float32Array(Math.floor(blob.byteLength / 4));
  new Uint8Array(out.buffer).set(blob.subarray(0, out.byteLength * 4));
  return out;
}
