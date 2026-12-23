import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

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
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  applySchema(db);
  backfillNoteTags(db);
  return db;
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
 * Populates note_tags from notes.tags for databases that predate the table.
 * The marker is written in the same transaction as the rows, so an interrupted
 * backfill rolls back and is retried on the next open.
 */
function backfillNoteTags(db: DatabaseSync): void {
  const isDone = () => db.prepare("SELECT 1 FROM meta WHERE key = ?").get(NOTE_TAGS_BACKFILL_KEY);
  // Fast path: no write lock when already backfilled, so opening never
  // contends with another process that is writing.
  if (isDone()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!isDone()) {
      const insert = db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?, ?)");
      const rows = db.prepare("SELECT id, tags FROM notes").all() as unknown as Array<{
        id: string;
        tags: string;
      }>;
      for (const row of rows) {
        for (const tag of normalizeTags(parseTags(row.tags))) insert.run(row.id, tag);
      }
      db.prepare("INSERT INTO meta (key, value) VALUES (?, '1')").run(NOTE_TAGS_BACKFILL_KEY);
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
