import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../src/db/database.js";
import { NotesRepo, type NoteUpsert } from "../src/db/notesRepo.js";

function upsert(overrides: Partial<NoteUpsert> = {}): NoteUpsert {
  return {
    id: "x",
    title: "Title",
    text: "body text",
    folder: "Folder",
    account: "iCloud",
    createdAt: "2024-01-01T00:00:00.000Z",
    modifiedAt: "2024-01-02T00:00:00.000Z",
    tags: ["a"],
    snippet: "body text",
    contentHash: "hash",
    embedding: new Float32Array([1, 0, 0, 0]),
    embeddingModel: "hash-4",
    indexedAt: "2024-01-03T00:00:00.000Z",
    ...overrides,
  };
}

test("upsert inserts then updates and bumps generation", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  const g0 = repo.generation;
  repo.upsert(upsert({ id: "a", title: "First" }));
  assert.ok(repo.generation > g0);
  assert.equal(repo.count(), 1);
  repo.upsert(upsert({ id: "a", title: "Second" }));
  assert.equal(repo.count(), 1);
  assert.equal(repo.getStoredNote("a")!.title, "Second");
});

test("embeddings round-trip through BLOB storage", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  repo.upsert(upsert({ id: "a", embedding: new Float32Array([0.5, -0.25, 1, 0.125]) }));
  const [entry] = repo.allEmbeddings("hash-4");
  assert.ok(entry);
  assert.deepEqual(Array.from(entry!.vector), [0.5, -0.25, 1, 0.125]);
});

test("allEmbeddings filters by model", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  repo.upsert(upsert({ id: "a", embeddingModel: "hash-4" }));
  repo.upsert(upsert({ id: "b", embeddingModel: "other-model" }));
  assert.equal(repo.allEmbeddings("hash-4").length, 1);
  assert.equal(repo.allEmbeddings().length, 2);
});

test("queryByDate filters inclusively and orders desc", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  repo.upsert(upsert({ id: "jan", createdAt: "2024-01-15T00:00:00.000Z" }));
  repo.upsert(upsert({ id: "mar", createdAt: "2024-03-15T00:00:00.000Z" }));
  repo.upsert(upsert({ id: "may", createdAt: "2024-05-15T00:00:00.000Z" }));
  const hits = repo.queryByDate(
    "created",
    "2024-02-01T00:00:00.000Z",
    "2024-04-01T00:00:00.000Z",
    10,
  );
  assert.deepEqual(hits.map((h) => h.id), ["mar"]);
});

test("queryByMetadata matches folder and account/author substrings", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  repo.upsert(upsert({ id: "w", folder: "Work Projects", account: "iCloud" }));
  repo.upsert(upsert({ id: "p", folder: "Personal", account: "On My Mac" }));
  assert.deepEqual(repo.queryByMetadata({ folder: "work" }, 10).map((h) => h.id), ["w"]);
  assert.deepEqual(repo.queryByMetadata({ author: "my mac" }, 10).map((h) => h.id), ["p"]);
});

test("deleteByIds removes rows", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  repo.upsert(upsert({ id: "a" }));
  repo.upsert(upsert({ id: "b" }));
  assert.equal(repo.deleteByIds(["a"]), 1);
  assert.equal(repo.count(), 1);
  assert.deepEqual([...repo.allIds()], ["b"]);
});

test("meta get/set persists values", () => {
  const repo = new NotesRepo(openDatabase(":memory:"));
  assert.equal(repo.metaGet("k"), undefined);
  repo.metaSet("k", "v1");
  repo.metaSet("k", "v2");
  assert.equal(repo.metaGet("k"), "v2");
});

import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

function tagRows(db: DatabaseSync, id: string): string[] {
  return (
    db.prepare("SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag").all(id) as Array<{
      tag: string;
    }>
  ).map((r) => r.tag);
}

/** Undo what openDatabase adds for note_tags, leaving a db from before the table existed. */
function makeLegacy(db: DatabaseSync): void {
  db.exec(`
    DROP TRIGGER note_tags_after_insert;
    DROP TRIGGER note_tags_after_update;
    DROP TABLE note_tags;
    DELETE FROM meta WHERE key = 'note_tags_backfilled';
  `);
}

/** Write a note the way servers from before note_tags do: the notes row only. */
function legacyUpsert(db: DatabaseSync, id: string, tags: string[]): void {
  db.prepare(
    `INSERT INTO notes (id, tags) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET tags = excluded.tags`,
  ).run(id, JSON.stringify(tags));
}

test("upsert replaces tag rows and delete removes them", () => {
  const db = openDatabase(":memory:");
  const repo = new NotesRepo(db);
  repo.upsert(upsert({ id: "a", tags: ["Work", "work", "Éa"] }));
  assert.deepEqual(tagRows(db, "a"), ["work", "éa"]);
  repo.upsert(upsert({ id: "a", tags: ["home"] }));
  assert.deepEqual(tagRows(db, "a"), ["home"]);
  repo.deleteByIds(["a"]);
  assert.deepEqual(tagRows(db, "a"), []);
});

test("failed upsert rolls back note and tag rows", () => {
  const db = openDatabase(":memory:");
  const repo = new NotesRepo(db);
  repo.upsert(upsert({ id: "a", tags: ["old"] }));
  const g = repo.generation;
  assert.throws(() => repo.upsert(upsert({ id: "a", tags: ["new"], title: null as never })));
  assert.deepEqual(tagRows(db, "a"), ["old"]);
  assert.equal(repo.getStoredNote("a")!.title, "Title");
  assert.equal(repo.generation, g);
});

test("opening a pre-note_tags database backfills once, tolerating bad JSON", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-bf-")), "legacy.db");
  const first = openDatabase(path);
  const ins = first.prepare("INSERT INTO notes (id, tags) VALUES (?, ?)");
  ins.run("a", JSON.stringify(["Work", "ÉCOLE"]));
  ins.run("bad", "{not json");
  ins.run("obj", '{"x":1}');
  makeLegacy(first);
  first.close();

  const second = openDatabase(path);
  assert.deepEqual(tagRows(second, "a"), ["work", "école"]);
  assert.deepEqual(tagRows(second, "bad"), []);
  // Triggers present: a later open must not rebuild (and so not re-add these rows).
  second.exec("DELETE FROM note_tags");
  second.close();
  const third = openDatabase(path);
  assert.deepEqual(tagRows(third, "a"), []);
  third.close();
});

test("interrupted backfill rolls back and is retried on next open", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-bf-")), "legacy.db");
  const first = openDatabase(path);
  first.prepare("INSERT INTO notes (id, tags) VALUES (?, ?)").run("a", '["x"]');
  makeLegacy(first);
  // Makes the final marker insert fail, after the triggers and rows are written.
  first.exec("CREATE TRIGGER boom BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'boom'); END");
  first.close();
  assert.throws(() => openDatabase(path));

  const raw = new DatabaseSync(path);
  raw.exec("DROP TRIGGER boom");
  raw.close();
  const db = openDatabase(path);
  assert.deepEqual(tagRows(db, "a"), ["x"]);
  db.close();
});

test("opening an already-backfilled database succeeds while another connection holds the write lock", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-bf-")), "locked.db");
  openDatabase(path).close();
  const writer = new DatabaseSync(path);
  writer.exec("BEGIN IMMEDIATE");
  try {
    const db = openDatabase(path);
    db.close();
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("a legacy connection opened before the upgrade keeps note_tags current", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-tr-")), "shared.db");
  const setup = openDatabase(path);
  makeLegacy(setup);
  setup.close();
  const legacy = new DatabaseSync(path);
  legacyUpsert(legacy, "a", ["old", "keep"]);

  const db = openDatabase(path);
  legacyUpsert(legacy, "a", ["keep", "école"]);
  legacyUpsert(legacy, "b", ["new", "new"]);
  assert.deepEqual(tagRows(db, "a"), ["keep", "école"]);
  assert.deepEqual(tagRows(db, "b"), ["new"]);
  legacyUpsert(legacy, "b", []);
  assert.deepEqual(tagRows(db, "b"), []);
  legacy.close();
  db.close();
});

test("opening a backfilled database without triggers repairs stale tag rows", () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-tr-")), "stale.db");
  const first = openDatabase(path);
  legacyUpsert(first, "a", ["old"]);
  first.exec("DROP TRIGGER note_tags_after_insert; DROP TRIGGER note_tags_after_update");
  legacyUpsert(first, "a", ["new"]);
  assert.deepEqual(tagRows(first, "a"), ["old"]);
  first.close();

  const second = openDatabase(path);
  assert.deepEqual(tagRows(second, "a"), ["new"]);
  second.close();
});

test("the first open after the upgrade waits for another writer", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "notes-tr-")), "busy.db");
  const setup = openDatabase(path);
  makeLegacy(setup);
  setup.close();

  // openDatabase blocks this thread, so the competing writer needs its own.
  const locked = new Int32Array(new SharedArrayBuffer(4));
  const writer = new Worker(
    `const { workerData } = require("node:worker_threads");
     const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(workerData.path);
     db.exec("BEGIN IMMEDIATE; INSERT INTO notes (id, tags) VALUES ('a', '[\\"x\\"]')");
     Atomics.store(workerData.locked, 0, 1);
     Atomics.notify(workerData.locked, 0);
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
     db.exec("COMMIT");
     db.close();`,
    { eval: true, workerData: { path, locked } },
  );
  const exited = new Promise((resolve) => writer.once("exit", resolve));
  assert.notEqual(Atomics.wait(locked, 0, 0, 10_000), "timed-out");
  const db = openDatabase(path);
  assert.deepEqual(tagRows(db, "a"), ["x"]);
  db.close();
  assert.equal(await exited, 0);
});

/** Whether `text` stands anywhere in the index file or its write-ahead log. */
function onDisk(path: string, text: string): boolean {
  return [path, `${path}-wal`].some((file) => existsSync(file) && readFileSync(file).includes(text));
}

/** An index whose file still holds text that a version without secure_delete removed. */
function indexWithLeftovers(name: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "notes-old-")), name);
  const db = openDatabase(path);
  db.exec("PRAGMA secure_delete = OFF");
  const repo = new NotesRepo(db);
  repo.upsert(upsert({ id: "a", text: "leftover-secret ".repeat(1000) }));
  repo.upsert(upsert({ id: "a", text: "" }));
  repo.upsert(upsert({ id: "b", text: "kept text", tags: ["b"] }));
  db.exec("DELETE FROM meta");
  db.close();
  assert.ok(onDisk(path, "leftover-secret"));
  return path;
}

test("opening an older index once clears text that earlier versions left in its file", () => {
  const path = indexWithLeftovers("old.db");
  const other = new DatabaseSync(path); // another server, idle, keeps the log file alive
  other.prepare("SELECT COUNT(*) FROM notes").get();
  const db = openDatabase(path);
  assert.equal(onDisk(path, "leftover-secret"), false);
  assert.equal(new NotesRepo(db).getStoredNote("b")!.text, "kept text");
  assert.deepEqual(tagRows(db, "b"), ["b"]);
  db.close();

  // Done once: a later open leaves the free space alone.
  other.exec("CREATE TABLE junk (x); INSERT INTO junk VALUES (zeroblob(100000)); DROP TABLE junk;");
  const again = openDatabase(path);
  assert.notEqual((again.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count, 0);
  again.close();
  other.close();
});

test("an older index still opens while a reader blocks its cleanup, which the next open repeats", () => {
  const path = indexWithLeftovers("busy.db");
  const reader = new DatabaseSync(path);
  reader.exec("BEGIN; SELECT COUNT(*) FROM notes;");
  const db = openDatabase(path);
  assert.equal(new NotesRepo(db).count(), 2);
  assert.ok(onDisk(path, "leftover-secret"));
  reader.exec("COMMIT");
  openDatabase(path).close();
  assert.equal(onDisk(path, "leftover-secret"), false);
  db.close();
  reader.close();
});
