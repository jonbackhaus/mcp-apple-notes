import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { openDatabase } from "../src/db/database.js";
import { NotesRepo } from "../src/db/notesRepo.js";
import { HashingEmbeddingProvider } from "../src/embeddings/hashing.js";
import { AppleNotesSource, JXA_SCRIPT, NotesPermissionError } from "../src/notes/appleNotes.js";
import { Indexer } from "../src/search/indexer.js";
import { VectorStore } from "../src/search/vectorStore.js";

/**
 * Build an Indexer wired to a real {@link AppleNotesSource} whose osascript
 * runner is stubbed, so the reindex path can be exercised hermetically.
 */
async function buildIndexer(source: AppleNotesSource): Promise<Indexer> {
  const db = openDatabase(":memory:");
  const repo = new NotesRepo(db);
  const embeddings = new HashingEmbeddingProvider(256);
  await embeddings.init();
  const vectors = new VectorStore(embeddings.dimensions);
  const indexer = new Indexer(source, repo, embeddings, vectors);
  indexer.loadVectors();
  return indexer;
}

test("fetchNotes raises NotesPermissionError when osascript reports a -1743 denial", async () => {
  // JXA's top-level authorization failure surfaces as a structured sentinel
  // instead of an empty array.
  const denial = JSON.stringify({
    __error: "execution error: Not authorized to send Apple events to Notes. (-1743)",
  });
  const source = new AppleNotesSource(1000, async () => denial);

  await assert.rejects(
    () => source.fetchNotes(),
    (err: unknown) => {
      assert.ok(
        err instanceof NotesPermissionError,
        `expected NotesPermissionError, got ${(err as Error)?.name}: ${(err as Error)?.message}`,
      );
      assert.match((err as Error).message, /System Settings/);
      assert.match((err as Error).message, /Automation/);
      return true;
    },
  );
});

test("fetchNotes returns no notes for an empty but authorized Notes library", async () => {
  const source = new AppleNotesSource(1000, async () => '{"notes":[],"unreadable":[]}');
  const { notes } = await source.fetchNotes();
  assert.deepEqual(notes, []);
});

test("fetchNotes still parses a normal note array", async () => {
  const payload = JSON.stringify({ unreadable: [], notes: [
    {
      id: "n1",
      title: "Hi",
      text: "hello",
      isHtml: false,
      folder: "Notes",
      account: "iCloud",
      createdAt: null,
      modifiedAt: null,
    },
  ] });
  const source = new AppleNotesSource(1000, async () => payload);
  const { notes } = await source.fetchNotes();
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.id, "n1");
});

test("reindex fails with NotesPermissionError on a -1743 denial", async () => {
  const denial = JSON.stringify({
    __error: "execution error: Not authorized to send Apple events to Notes. (-1743)",
  });
  const indexer = await buildIndexer(new AppleNotesSource(1000, async () => denial));
  await assert.rejects(() => indexer.reindex(), NotesPermissionError);
});

test("reindex of an empty but authorized library succeeds with total 0", async () => {
  const indexer = await buildIndexer(new AppleNotesSource(1000, async () => '{"notes":[],"unreadable":[]}'));
  const stats = await indexer.reindex();
  assert.equal(stats.added, 0);
  assert.equal(stats.total, 0);
});

/** Run the real JXA script against a fake Notes app. */
function runScript(accounts: unknown[]): Promise<string> {
  const context = { Application: () => ({ accounts: () => accounts }) };
  return Promise.resolve(runInNewContext(`(${JXA_SCRIPT})`, context)(["0"]) as string);
}

const fail = () => {
  throw new Error("locked");
};

function fakeFolder(name: string, ids: string[], overrides: object = {}) {
  const each = <T>(value: T) => () => ids.map(() => value);
  return {
    name: () => name,
    notes: {
      id: () => ids,
      name: each("t"),
      creationDate: each(new Date(0)),
      modificationDate: each(new Date(0)),
      plaintext: each("x"),
    },
    folders: () => [],
    ...overrides,
  };
}

test("the JXA script reports folders it cannot read and still returns the rest", async () => {
  const locked = fakeFolder("Locked", [], { notes: { id: fail } });
  const accounts = [
    {
      name: () => "iCloud",
      folders: () => [
        fakeFolder("Open", ["a"], { folders: () => [locked, fakeFolder("Sub", ["b"])] }),
        fakeFolder("NoSubs", ["c"], { folders: fail }),
        fakeFolder("Empty", []),
        fakeFolder("Recently Deleted", ["z"], { folders: fail }),
      ],
    },
    { name: () => "Broken", folders: fail },
  ];
  const { notes, unreadable } = await new AppleNotesSource(1000, () =>
    runScript(accounts),
  ).fetchNotes();
  assert.deepEqual(notes.map((n) => n.id), ["a", "b", "c"]);
  assert.deepEqual(unreadable, ["iCloud/Locked", "iCloud/NoSubs/*", "Broken/*"]);
});

test("fetchNotes rejects empty output instead of reporting an empty library", async () => {
  await assert.rejects(new AppleNotesSource(1000, async () => "").fetchNotes(), /parse/);
});
