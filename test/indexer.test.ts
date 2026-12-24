import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotesRepo } from "../src/db/notesRepo.js";
import { HashingEmbeddingProvider } from "../src/embeddings/hashing.js";
import { Indexer } from "../src/search/indexer.js";
import { VectorStore } from "../src/search/vectorStore.js";
import { buildTestServices, FakeNotesSource, sampleNotes } from "./helpers.js";

test("initial reindex adds every note and builds vectors", async () => {
  const { services } = await buildTestServices();
  const stats = await services.indexer.reindex({ full: false });
  assert.equal(stats.added, 4);
  assert.equal(stats.updated, 0);
  assert.equal(stats.total, 4);
  assert.equal(services.vectors.size, 4);
  assert.equal(services.repo.count(), 4);
});

test("incremental reindex skips unchanged notes", async () => {
  const { services } = await buildTestServices();
  await services.indexer.reindex();
  const second = await services.indexer.reindex();
  assert.equal(second.added, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 4);
});

test("changed note is re-embedded on next reindex", async () => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();
  source.notes[0]!.text = "Completely different content about astronomy telescopes";
  source.notes[0]!.modifiedAt = "2024-06-01T00:00:00.000Z";
  const stats = await services.indexer.reindex();
  assert.equal(stats.updated, 1);
  assert.equal(stats.unchanged, 3);
});

test("full reindex prunes notes removed from the source", async () => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();
  source.notes = source.notes.filter((n) => n.id !== "n1");
  const stats = await services.indexer.reindex({ full: true });
  assert.equal(stats.removed, 1);
  assert.equal(stats.total, 3);
  assert.equal(services.vectors.size, 3);
  assert.equal(services.repo.getStoredNote("n1"), undefined);
});

test("limit caps how many notes are pulled", async () => {
  const { services } = await buildTestServices(sampleNotes());
  const stats = await services.indexer.reindex({ limit: 2 });
  assert.equal(stats.added, 2);
  assert.equal(stats.total, 2);
});

test("loadVectors warns when the index was built with a different model", async (t) => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();

  const output: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => {
    output.push(chunk);
    return true;
  });
  const isWarning = (line: string) => line.includes("Semantic search will return no results");

  services.indexer.loadVectors();
  assert.equal(output.some(isWarning), false);

  const other = new HashingEmbeddingProvider(128);
  new Indexer(source, services.repo, other, new VectorStore(other.dimensions)).loadVectors();
  const warning = output.find(isWarning);
  assert.ok(warning);
  assert.ok(warning.includes(services.embeddings.id) && warning.includes(other.id));
});

test("reindex populates the vector store once, via a single load", async (t) => {
  const { services } = await buildTestServices();
  const setSpy = t.mock.method(services.vectors, "set");
  const deleteSpy = t.mock.method(services.vectors, "delete");
  await services.indexer.reindex({ full: true });
  // load() calls set() once per vector; the loop must add no extra writes.
  assert.equal(setSpy.mock.callCount(), 4);
  assert.equal(deleteSpy.mock.callCount(), 0);
  assert.equal(services.vectors.size, 4);
});

test("reindex keeps already-upserted chunks searchable when embedding fails midway", async (t) => {
  // 257 notes span two embed chunks (256 + 1).
  const notes = Array.from({ length: 257 }, (_, i) => ({
    ...sampleNotes()[0]!,
    id: `bulk-${i}`,
    title: `Note ${i}`,
  }));
  const { services } = await buildTestServices(notes);
  const embeddings = (
    services.indexer as unknown as { embeddings: HashingEmbeddingProvider }
  ).embeddings;
  const real = embeddings.embed.bind(embeddings);
  let calls = 0;
  t.mock.method(embeddings, "embed", async (texts: string[]) => {
    calls += 1;
    if (calls === 2) throw new Error("boom");
    return real(texts);
  });
  await assert.rejects(services.indexer.reindex(), /boom/);
  assert.equal(services.repo.count(), 256);
  assert.equal(services.vectors.size, 256);
});

/** Index the sample notes with a stand-in for a real model, then return an indexer on `next`. */
async function reindexerAfterRealModel(next: HashingEmbeddingProvider) {
  const { services, source } = await buildTestServices();
  const real = new HashingEmbeddingProvider(384);
  Object.defineProperty(real, "id", { value: "transformers:test" });
  await new Indexer(source, services.repo, real, new VectorStore(384)).reindex();
  const indexer = new Indexer(source, services.repo, next, new VectorStore(next.dimensions));
  return { indexer, repo: services.repo, source };
}

test("fallback hashing refuses to reindex over a real model's embeddings", async () => {
  const { indexer, repo, source } = await reindexerAfterRealModel(
    new HashingEmbeddingProvider(256, true),
  );
  source.notes[0]!.text = "changed";
  const before = repo.allEmbeddings("transformers:test");
  for (const full of [false, true]) {
    await assert.rejects(indexer.reindex({ full }), /Reindex refused.*transformers:test/);
  }
  assert.equal(before.length, 4);
  assert.deepEqual(repo.allEmbeddings("transformers:test"), before);
  assert.equal(repo.metaGet("embedding_model"), "transformers:test");
});

test("explicitly chosen hashing may replace a real model's embeddings", async () => {
  const { indexer, repo } = await reindexerAfterRealModel(new HashingEmbeddingProvider(256));
  assert.equal((await indexer.reindex()).updated, 4);
  assert.equal(repo.allEmbeddings("hash-256").length, 4);
});

test("fallback hashing still indexes an empty or hash-only index", async () => {
  const { services } = await buildTestServices();
  const fallback = new HashingEmbeddingProvider(256, true);
  const source = new FakeNotesSource(sampleNotes());
  const indexer = new Indexer(source, services.repo, fallback, new VectorStore(256));
  assert.equal((await indexer.reindex()).added, 4);
  assert.equal((await indexer.reindex({ full: true })).updated, 4);
});

test("fallback hashing keeps real embeddings another process stores during its fetch", async (t) => {
  const { services, source } = await buildTestServices();
  const real = new HashingEmbeddingProvider(384);
  Object.defineProperty(real, "id", { value: "transformers:test" });
  const other = new Indexer(
    new FakeNotesSource(sampleNotes()), services.repo, real, new VectorStore(384),
  );
  t.mock.method(source, "fetchNotes", async () => {
    await other.reindex();
    return { notes: sampleNotes(), unreadable: [], unreadableNotes: [] };
  });
  const fallback = new HashingEmbeddingProvider(256, true);
  const indexer = new Indexer(source, services.repo, fallback, new VectorStore(256));
  await assert.rejects(indexer.reindex(), /Reindex refused.*transformers:test/);
  assert.equal(services.repo.allEmbeddings("transformers:test").length, 4);
  assert.equal(services.repo.metaGet("embedding_model"), "transformers:test");
});

test("fallback hashing does not prune real embeddings stored during a fetch that returns nothing", async (t) => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();
  const real = new HashingEmbeddingProvider(384);
  Object.defineProperty(real, "id", { value: "transformers:test" });
  const other = new Indexer(
    new FakeNotesSource(sampleNotes()), services.repo, real, new VectorStore(384),
  );
  t.mock.method(source, "fetchNotes", async () => {
    await other.reindex();
    return { notes: [], unreadable: [], unreadableNotes: [] };
  });
  const fallback = new HashingEmbeddingProvider(256, true);
  const indexer = new Indexer(source, services.repo, fallback, new VectorStore(256));
  await assert.rejects(indexer.reindex({ full: true }), /Reindex refused.*transformers:test/);
  assert.equal(services.repo.allEmbeddings("transformers:test").length, 4);
});

test("full reindex does not prune when some folders could not be read", async () => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();
  source.notes = source.notes.filter((n) => n.folder !== "Work");
  source.unreadable = ["iCloud/Work"];
  const stats = await services.indexer.reindex({ full: true });
  assert.equal(stats.removed, 0);
  assert.equal(stats.total, 4);
  assert.deepEqual(stats.unreadableFolders, ["iCloud/Work"]);

  source.unreadable = [];
  assert.equal((await services.indexer.reindex({ full: true })).removed, 2);
});

/** What the index still holds of note n4, whose text is about a budget and tagged #work. */
function tracesOfN4(repo: NotesRepo) {
  const { title, text, snippet, tags } = repo.getStoredNote("n4")!;
  return { title, text, snippet, tags, tagged: repo.findByTags(["work"]).map((m) => m.note.id) };
}

const N4_TITLE_ONLY = {
  title: "Meeting #alice", text: "", snippet: "", tags: ["alice"], tagged: ["n2"],
};

function lockN4(source: FakeNotesSource): void {
  source.notes = source.notes.map((n) =>
    n.id === "n4" ? { ...n, title: "Meeting #alice", text: "", locked: true } : n,
  );
}

test("fallback hashing still removes the text of a note locked since", async () => {
  const { indexer, repo, source } = await reindexerAfterRealModel(
    new HashingEmbeddingProvider(256, true),
  );
  lockN4(source);
  source.notes[0]!.text = "changed";
  const kept = repo.allEmbeddings("transformers:test").filter((e) => e.id !== "n4");
  await assert.rejects(indexer.reindex(), /Reindex refused/);
  assert.deepEqual(tracesOfN4(repo), N4_TITLE_ONLY);
  // The embedding was made from the text, so it goes too; the others stay.
  assert.deepEqual(repo.allEmbeddings(), kept);
  assert.match(repo.getStoredNote("n1")!.text, /milk/);

  // Once the model works again, the title gets its embedding, which later refusals keep.
  const real = new HashingEmbeddingProvider(384);
  Object.defineProperty(real, "id", { value: "transformers:test" });
  await new Indexer(source, repo, real, new VectorStore(384)).reindex();
  assert.equal(repo.allEmbeddings("transformers:test").length, 4);
  await assert.rejects(indexer.reindex(), /Reindex refused/);
  assert.equal(repo.allEmbeddings("transformers:test").length, 4);
});

test("a locked note's text is removed even if embedding then fails", async (t) => {
  const { services, source } = await buildTestServices();
  await services.indexer.reindex();
  lockN4(source);
  t.mock.method(services.embeddings, "embed", async () => {
    throw new Error("boom");
  });
  await assert.rejects(services.indexer.reindex(), /boom/);
  assert.deepEqual(tracesOfN4(services.repo), N4_TITLE_ONLY);
});
