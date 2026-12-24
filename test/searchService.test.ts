import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDatabase } from "../src/db/database.js";
import { NotesRepo } from "../src/db/notesRepo.js";
import { HashingEmbeddingProvider } from "../src/embeddings/hashing.js";
import { Indexer } from "../src/search/indexer.js";
import { SearchService, type TagMatch } from "../src/search/searchService.js";
import { VectorStore } from "../src/search/vectorStore.js";
import type { RawNote, SearchResult } from "../src/types.js";
import { normalizeBoundary } from "../src/search/searchService.js";
import { buildTestServices, FakeNotesSource, sampleNotes } from "./helpers.js";

async function indexedServices() {
  const harness = await buildTestServices();
  await harness.services.indexer.reindex({ full: true });
  return harness.services;
}

test("searchTitle tolerates typos", async () => {
  const s = await indexedServices();
  const hits = s.search.searchTitle("grocary list");
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]!.id, "n1");
  assert.ok(hits[0]!.score !== undefined);
});

/** Opens connections to one index file, each with its own caches, as separate servers have. */
async function sharedIndex(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "notes-shared-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const embeddings = new HashingEmbeddingProvider(256);
  await embeddings.init();
  return (notes: RawNote[]) => {
    const db = openDatabase(join(dir, "index.db"));
    t.after(() => db.close());
    const repo = new NotesRepo(db);
    const vectors = new VectorStore(256);
    return {
      indexer: new Indexer(new FakeNotesSource(notes), repo, embeddings, vectors),
      search: new SearchService(repo, embeddings, vectors),
    };
  };
}

test("searchTitle returns what another process has since written to the index", async (t) => {
  const open = await sharedIndex(t);
  const [note] = sampleNotes();
  const a = open([note!]);
  await a.indexer.reindex();
  assert.match(a.search.searchTitle("Grocery")[0]!.snippet, /milk/);

  const locked = { ...note!, text: "", locked: true };
  const added = { ...note!, id: "new", title: "Zebra" };
  await open([locked, added]).indexer.reindex();
  const [hit] = a.search.searchTitle("Grocery");
  assert.deepEqual([hit?.id, hit?.snippet, hit?.tags], ["n1", "", []]);
  assert.equal(a.search.searchTitle("Zebra")[0]?.id, "new");
});

test("searchSemantic uses embeddings another process has since written to the index", async (t) => {
  const open = await sharedIndex(t);
  const [note, , pasta] = sampleNotes();
  const a = open([note!]);
  await a.indexer.reindex();
  const query = "buy milk eggs bread and coffee";
  const [before] = await a.search.searchSemantic(query);

  await open([{ ...note!, text: "", locked: true }, pasta!]).indexer.reindex();
  assert.equal(a.search.status().vectorCount, 2);
  const after = (await a.search.searchSemantic(query)).find((hit) => hit.id === "n1");
  assert.ok(after!.score! < before!.score!, "still matches on the removed text");
  assert.equal((await a.search.searchSemantic("boil pasta with tomato sauce"))[0]?.id, "n3");
});

test("searchTags matches any/all", async () => {
  const s = await indexedServices();
  const anyWork = s.search.searchTags(["work"]);
  assert.deepEqual(anyWork.map((h) => h.id).sort(), ["n2", "n4"]);

  const allWorkPlanning = s.search.searchTags(["work", "planning"], "all");
  assert.deepEqual(allWorkPlanning.map((h) => h.id), ["n2"]);

  // Leading '#' is tolerated.
  assert.equal(s.search.searchTags(["#food"]).length, 1);
});

test("searchSemantic ranks the conceptually closest note first", async () => {
  const s = await indexedServices();
  const hits = await s.search.searchSemantic("boil pasta with tomato sauce", 3);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]!.id, "n3");
  assert.ok(hits[0]!.score !== undefined);
});

test("searchDate filters by created range inclusively", async () => {
  const s = await indexedServices();
  const hits = s.search.searchDate("created", "2024-03-01", "2024-03-31");
  assert.deepEqual(hits.map((h) => h.id), ["n2"]);
});

test("searchDate with only a lower bound on modified", async () => {
  const s = await indexedServices();
  const hits = s.search.searchDate("modified", "2024-03-01", null);
  assert.deepEqual(hits.map((h) => h.id).sort(), ["n2", "n4"]);
});

test("searchMetadata filters by folder and account/author", async () => {
  const s = await indexedServices();
  assert.deepEqual(
    s.search.searchMetadata({ folder: "Work" }).map((h) => h.id).sort(),
    ["n2", "n4"],
  );
  assert.deepEqual(
    s.search.searchMetadata({ author: "On My Mac" }).map((h) => h.id),
    ["n3"],
  );
});

test("getNote returns full text; listFolders and status report the index", async () => {
  const s = await indexedServices();
  const note = s.search.getNote("n3");
  assert.ok(note);
  assert.match(note!.text, /tomato sauce & basil/);
  assert.deepEqual(note!.tags.sort(), ["food", "recipe"]);

  const folders = s.search.listFolders();
  assert.ok(folders.some((f) => f.folder === "Work" && f.count === 2));

  const status = s.search.status();
  assert.equal(status.totalNotes, 4);
  assert.equal(status.vectorCount, 4);
});

test("normalizeBoundary expands bare dates and rejects garbage", () => {
  assert.equal(normalizeBoundary("2024-01-01", false), "2024-01-01T00:00:00.000Z");
  assert.equal(normalizeBoundary("2024-01-01", true), "2024-01-01T23:59:59.999Z");
  assert.throws(() => normalizeBoundary("not-a-date", false));
});

/** The pre-index algorithm: scan every note and filter parsed tags in memory. */
function legacySearchTags(
  all: SearchResult[],
  tags: string[],
  match: TagMatch,
  limit: number,
): SearchResult[] {
  const wanted = tags.map((t) => t.trim().replace(/^#/, "").toLowerCase()).filter((t) => t);
  if (wanted.length === 0) return [];
  const scored: SearchResult[] = [];
  for (const note of all) {
    const noteTags = new Set(note.tags.map((t) => t.toLowerCase()));
    const matched = wanted.filter((t) => noteTags.has(t));
    const ok = match === "all" ? matched.length === wanted.length : matched.length > 0;
    if (ok) scored.push({ ...note, score: Number((matched.length / wanted.length).toFixed(4)) });
  }
  scored.sort(
    (a, b) =>
      (b.score ?? 0) - (a.score ?? 0) || (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""),
  );
  return scored.slice(0, limit);
}

function tagFixture() {
  const db = openDatabase(":memory:");
  const repo = new NotesRepo(db);
  const rows: Array<[string, string[], string | null]> = [
    ["a", ["Work", "plan"], "2024-01-01T00:00:00.000Z"],
    ["b", ["work"], "2024-01-01T00:00:00.000Z"], // ties with a on date and score
    ["c", ["WORK", "Plan", "home"], "2024-03-01T00:00:00.000Z"],
    ["d", ["ÉCOLE", "straße", "İstanbul"], "2024-02-01T00:00:00.000Z"],
    ["e", ["école", "work"], null],
    ["f", ["dup", "DUP", "Dup"], "2024-02-01T00:00:00.000Z"],
    ["g", [], "2024-04-01T00:00:00.000Z"],
    ["h", ["#hash", "has space"], "2024-02-01T00:00:00.000Z"],
    ["i", ["plan"], "2024-01-01T00:00:00.000Z"],
  ];
  for (const [id, tags, modifiedAt] of rows) {
    repo.upsert({
      id, title: id, text: "", folder: "F", account: "A", createdAt: null, modifiedAt, tags,
      snippet: "", contentHash: "h", embedding: null, embeddingModel: null, indexedAt: "x",
    });
  }
  // Tags JSON that parseTags tolerates but that has no usable tags.
  db.prepare("INSERT INTO notes (id, tags) VALUES ('bad', 'oops')").run();
  const search = new SearchService(repo, new HashingEmbeddingProvider(4), new VectorStore(4));
  return { db, repo, search };
}

test("searchTags matches the legacy in-memory algorithm", () => {
  const { repo, search } = tagFixture();
  const cases: string[][] = [
    ["work"], ["Work", "plan"], ["#WORK", " #plan ", "home"], ["work", "work", "plan"],
    ["work", "work", "nope"], ["école"], ["ÉCOLE", "STRASSE"], ["straße"], ["i\u0307stanbul"],
    ["İstanbul"], ["dup"], ["DUP", "dup"], ["", "  ", "#"], [], ["nope"], ["#hash"], ["hash"],
    ["##hash"], ["has space"], ["work", "école", "plan", "home", "dup"],
  ];
  for (const tags of cases) {
    for (const match of ["any", "all"] as const) {
      for (const limit of [20, 2, 1]) {
        assert.deepEqual(
          search.searchTags(tags, match, limit),
          legacySearchTags(repo.allResults(), tags, match, limit),
          JSON.stringify({ tags, match, limit }),
        );
      }
    }
  }
});

test("searchTags handles thousands of query tags", () => {
  const { repo, search } = tagFixture();
  const many = Array.from({ length: 50_000 }, (_, i) => `t${i}`).concat(["work"]);
  assert.deepEqual(
    search.searchTags(many, "any"),
    legacySearchTags(repo.allResults(), many, "any", 20),
  );
});

test("tag lookup uses the tag index and does not scan notes", () => {
  const { db } = tagFixture();
  const plan = (
    db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT n.rowid, n.id, t.tag
         FROM note_tags t JOIN notes n ON n.id = t.note_id
         WHERE t.tag IN (SELECT value FROM json_each(?))`,
      )
      .all('["work"]') as Array<{ detail: string }>
  ).map((r) => r.detail);
  assert.ok(plan.some((d) => /SEARCH t USING (COVERING )?INDEX idx_note_tags_tag/.test(d)), plan.join("\n"));
  assert.ok(!plan.some((d) => /SCAN (n|notes)\b/.test(d)), plan.join("\n"));
  assert.ok(!plan.some((d) => /SCAN t\b/.test(d)), plan.join("\n"));
});
