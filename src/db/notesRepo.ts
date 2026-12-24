import type { DatabaseSync } from "node:sqlite";
import { blobToVector, normalizeTags, parseTags, truncateWal, vectorToBlob } from "./database.js";
import type { SearchResult, StoredNote } from "../types.js";

/** A note ready to be written to the index (post-processing). */
export interface NoteUpsert {
  id: string;
  title: string;
  text: string;
  folder: string;
  account: string;
  createdAt: string | null;
  modifiedAt: string | null;
  tags: string[];
  snippet: string;
  contentHash: string;
  embedding: Float32Array | null;
  embeddingModel: string | null;
  indexedAt: string;
}

/** Existing per-note fingerprint used to decide whether re-embedding is needed. */
export interface NoteFingerprint {
  contentHash: string;
  embeddingModel: string | null;
  hasEmbedding: boolean;
}

interface NoteRow {
  id: string;
  title: string;
  text: string;
  folder: string;
  account: string;
  created_at: string | null;
  modified_at: string | null;
  tags: string;
  snippet: string;
  content_hash: string;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_dims: number | null;
  indexed_at: string | null;
}

function rowToResult(row: NoteRow): SearchResult {
  return {
    id: row.id,
    title: row.title,
    folder: row.folder,
    account: row.account,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    tags: parseTags(row.tags),
    snippet: row.snippet,
  };
}

/**
 * Data gateway over the `notes` table. Owns an in-memory `generation` counter
 * that increments on every write, by this or another connection, so caches
 * (fuzzy index, vector store) can cheaply detect staleness.
 */
export class NotesRepo {
  private generationValue = 0;
  private dataVersion: number | undefined;

  constructor(private readonly db: DatabaseSync) {}

  get generation(): number {
    // SQLite changes data_version when another connection commits, not for our own writes.
    const row = this.db.prepare("PRAGMA data_version").get() as unknown as { data_version: number };
    if (this.dataVersion !== row.data_version) {
      this.dataVersion = row.data_version;
      this.touch();
    }
    return this.generationValue;
  }

  private touch(): void {
    this.generationValue += 1;
  }

  /**
   * Write a note and its tags. `beforeWrite` runs once the write lock is held,
   * so what it reads cannot change before the write; throwing cancels it.
   */
  upsert(note: NoteUpsert, beforeWrite?: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      beforeWrite?.();
      this.writeNote(note);
      this.db.prepare("DELETE FROM note_tags WHERE note_id = ?").run(note.id);
      const insertTag = this.db.prepare("INSERT INTO note_tags (note_id, tag) VALUES (?, ?)");
      for (const tag of normalizeTags(note.tags)) insertTag.run(note.id, tag);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.touch();
  }

  private writeNote(note: NoteUpsert): void {
    const stmt = this.db.prepare(`
      INSERT INTO notes (
        id, title, text, folder, account, created_at, modified_at,
        tags, snippet, content_hash, embedding, embedding_model, embedding_dims, indexed_at
      ) VALUES (
        $id, $title, $text, $folder, $account, $created_at, $modified_at,
        $tags, $snippet, $content_hash, $embedding, $embedding_model, $embedding_dims, $indexed_at
      )
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        text = excluded.text,
        folder = excluded.folder,
        account = excluded.account,
        created_at = excluded.created_at,
        modified_at = excluded.modified_at,
        tags = excluded.tags,
        snippet = excluded.snippet,
        content_hash = excluded.content_hash,
        embedding = excluded.embedding,
        embedding_model = excluded.embedding_model,
        embedding_dims = excluded.embedding_dims,
        indexed_at = excluded.indexed_at
    `);
    stmt.run({
      $id: note.id,
      $title: note.title,
      $text: note.text,
      $folder: note.folder,
      $account: note.account,
      $created_at: note.createdAt,
      $modified_at: note.modifiedAt,
      $tags: JSON.stringify(note.tags),
      $snippet: note.snippet,
      $content_hash: note.contentHash,
      $embedding: note.embedding ? vectorToBlob(note.embedding) : null,
      $embedding_model: note.embeddingModel,
      $embedding_dims: note.embedding ? note.embedding.length : null,
      $indexed_at: note.indexedAt,
    });
  }

  /**
   * Notes carrying any of the given (already lowercased) tags, via the
   * note_tags index. Each entry lists which of the given tags it matched.
   * Entries are in table (rowid) order, matching a full scan of `notes`.
   */
  findByTags(tags: string[]): Array<{ note: SearchResult; matched: Set<string> }> {
    if (tags.length === 0) return [];
    // json_each takes the tags as one bound value, avoiding SQL variable limits.
    const rows = this.db
      .prepare(
        `SELECT n.rowid AS rid, n.id, n.title, n.folder, n.account, n.created_at,
                n.modified_at, n.tags, n.snippet, t.tag AS matched_tag
         FROM note_tags t JOIN notes n ON n.id = t.note_id
         WHERE t.tag IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(tags)) as unknown as Array<NoteRow & { rid: number; matched_tag: string }>;
    const byId = new Map<string, { rid: number; note: SearchResult; matched: Set<string> }>();
    for (const row of rows) {
      let entry = byId.get(row.id);
      if (!entry) {
        entry = { rid: Number(row.rid), note: rowToResult(row), matched: new Set() };
        byId.set(row.id, entry);
      }
      entry.matched.add(row.matched_tag);
    }
    return [...byId.values()].sort((a, b) => a.rid - b.rid);
  }

  /**
   * Reduce the given notes to title and title tags wherever the index holds
   * their text, and clear removed text from the index files. The embedding was
   * made from the text, so it goes too; the next working reindex makes a new one.
   * Returns how many notes held text.
   */
  removeText(notes: Array<{ id: string; title: string; tags: string[] }>): number {
    let changes = 0;
    if (notes.length > 0) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // The note_tags triggers follow the change to tags.
        const stmt = this.db.prepare(
          `UPDATE notes SET title = ?, tags = ?, text = '', snippet = '', content_hash = '',
                  embedding = NULL, embedding_model = NULL, embedding_dims = NULL
           WHERE id = ? AND text <> ''`,
        );
        for (const note of notes) {
          changes += Number(stmt.run(note.title, JSON.stringify(note.tags), note.id).changes);
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      this.touch();
    }
    // Even with nothing to remove now: an earlier attempt may have been blocked.
    truncateWal(this.db);
    return changes;
  }

  /** Delete notes and their tags. `beforeWrite` works as in {@link upsert}. */
  deleteByIds(ids: string[], beforeWrite?: () => void): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    let changes: number;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      beforeWrite?.();
      const info = this.db.prepare(`DELETE FROM notes WHERE id IN (${placeholders})`).run(...ids);
      changes = Number(info.changes);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.touch();
    return changes;
  }

  fingerprints(): Map<string, NoteFingerprint> {
    const rows = this.db
      .prepare("SELECT id, content_hash, embedding_model, embedding FROM notes")
      .all() as unknown as Array<
      Pick<NoteRow, "id" | "content_hash" | "embedding_model" | "embedding">
    >;
    const map = new Map<string, NoteFingerprint>();
    for (const row of rows) {
      map.set(row.id, {
        contentHash: row.content_hash,
        embeddingModel: row.embedding_model,
        hasEmbedding: row.embedding != null,
      });
    }
    return map;
  }

  allIds(): Set<string> {
    const rows = this.db.prepare("SELECT id FROM notes").all() as unknown as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM notes").get() as unknown as {
      n: number;
    };
    return Number(row.n);
  }

  getStoredNote(id: string): StoredNote | undefined {
    const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as unknown as
      | NoteRow
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      title: row.title,
      text: row.text,
      folder: row.folder,
      account: row.account,
      createdAt: row.created_at,
      modifiedAt: row.modified_at,
      tags: parseTags(row.tags),
      snippet: row.snippet,
    };
  }

  getResult(id: string): SearchResult | undefined {
    const row = this.db
      .prepare(
        "SELECT id, title, folder, account, created_at, modified_at, tags, snippet FROM notes WHERE id = ?",
      )
      .get(id) as unknown as NoteRow | undefined;
    return row ? rowToResult(row) : undefined;
  }

  /** All notes as lightweight results (no body text). For in-memory filtering. */
  allResults(): SearchResult[] {
    const rows = this.db
      .prepare(
        "SELECT id, title, folder, account, created_at, modified_at, tags, snippet FROM notes",
      )
      .all() as unknown as NoteRow[];
    return rows.map(rowToResult);
  }

  /**
   * Every stored embedding, for loading into the in-memory vector store.
   * When `model` is given, only vectors produced by that embedding model are
   * returned (mixing models would make cosine distances meaningless).
   */
  allEmbeddings(model?: string): Array<{ id: string; vector: Float32Array }> {
    const sql = model
      ? "SELECT id, embedding FROM notes WHERE embedding IS NOT NULL AND embedding_model = ?"
      : "SELECT id, embedding FROM notes WHERE embedding IS NOT NULL";
    const rows = (model
      ? this.db.prepare(sql).all(model)
      : this.db.prepare(sql).all()) as unknown as Array<{ id: string; embedding: Uint8Array }>;
    return rows.map((r) => ({ id: r.id, vector: blobToVector(r.embedding) }));
  }

  /**
   * Model id of some stored non-hashing embedding (only that of note `id`, when
   * given), or undefined if there is none.
   */
  findSemanticModel(id?: string): string | undefined {
    const sql = `SELECT embedding_model AS model FROM notes
       WHERE embedding IS NOT NULL AND embedding_model NOT LIKE 'hash-%'`;
    const row = (id === undefined
      ? this.db.prepare(`${sql} LIMIT 1`).get()
      : this.db.prepare(`${sql} AND id = ?`).get(id)) as unknown as { model: string } | undefined;
    return row?.model;
  }

  queryByDate(
    field: "created" | "modified",
    from: string | null,
    to: string | null,
    limit: number,
  ): SearchResult[] {
    const column = field === "created" ? "created_at" : "modified_at";
    const clauses: string[] = [`${column} IS NOT NULL`];
    const params: string[] = [];
    if (from) {
      clauses.push(`${column} >= ?`);
      params.push(from);
    }
    if (to) {
      clauses.push(`${column} <= ?`);
      params.push(to);
    }
    const rows = this.db
      .prepare(
        `SELECT id, title, folder, account, created_at, modified_at, tags, snippet
         FROM notes WHERE ${clauses.join(" AND ")}
         ORDER BY ${column} DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as NoteRow[];
    return rows.map(rowToResult);
  }

  queryByMetadata(
    filters: { folder?: string; account?: string; author?: string; text?: string },
    limit: number,
  ): SearchResult[] {
    const clauses: string[] = ["1 = 1"];
    const params: string[] = [];
    if (filters.folder) {
      clauses.push("LOWER(folder) LIKE ?");
      params.push(`%${filters.folder.toLowerCase()}%`);
    }
    // "author" has no first-class field in Apple Notes; the closest real
    // metadata is the owning account, so we match author against account.
    const accountNeedle = filters.account ?? filters.author;
    if (accountNeedle) {
      clauses.push("LOWER(account) LIKE ?");
      params.push(`%${accountNeedle.toLowerCase()}%`);
    }
    if (filters.text) {
      clauses.push("(LOWER(title) LIKE ? OR LOWER(folder) LIKE ? OR LOWER(account) LIKE ?)");
      const needle = `%${filters.text.toLowerCase()}%`;
      params.push(needle, needle, needle);
    }
    const rows = this.db
      .prepare(
        `SELECT id, title, folder, account, created_at, modified_at, tags, snippet
         FROM notes WHERE ${clauses.join(" AND ")}
         ORDER BY modified_at DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as NoteRow[];
    return rows.map(rowToResult);
  }

  distinctFolders(): Array<{ folder: string; account: string; count: number }> {
    const rows = this.db
      .prepare(
        `SELECT folder, account, COUNT(*) AS count
         FROM notes GROUP BY folder, account ORDER BY account, folder`,
      )
      .all() as unknown as Array<{ folder: string; account: string; count: number }>;
    return rows.map((r) => ({ folder: r.folder, account: r.account, count: Number(r.count) }));
  }

  metaGet(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as unknown as
      | { value: string }
      | undefined;
    return row?.value;
  }

  metaSet(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
