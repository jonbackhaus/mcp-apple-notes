import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
async function buildIndexer(
  source: AppleNotesSource,
  repo = new NotesRepo(openDatabase(":memory:")),
): Promise<Indexer> {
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
  const source = new AppleNotesSource(1000, async () => '{"notes":[],"unreadable":[],"unreadableNotes":[]}');
  const { notes } = await source.fetchNotes();
  assert.deepEqual(notes, []);
});

test("fetchNotes still parses a normal note array", async () => {
  const payload = JSON.stringify({ unreadable: [], unreadableNotes: [], notes: [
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
  const indexer = await buildIndexer(new AppleNotesSource(1000, async () => '{"notes":[],"unreadable":[],"unreadableNotes":[]}'));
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
      passwordProtected: each(false),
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

/** A folder whose plaintext and body reads can be chosen independently. */
function bodyFolder(name: string, ids: string[], plaintext: () => unknown, body: () => unknown, subs: unknown[] = []) {
  const folder = fakeFolder(name, ids, { folders: () => subs });
  return { ...folder, notes: { ...folder.notes, plaintext, body } };
}

test("the JXA script omits and reports a folder whose note bodies cannot be read", async () => {
  const accounts = [
    {
      name: () => "iCloud",
      folders: () => [
        bodyFolder("NoBodies", ["a"], fail, fail, [fakeFolder("Sub", ["b"])]),
        bodyFolder("Html", ["c"], fail, () => ["<p>y</p>"]),
        bodyFolder("Empty", [], fail, fail),
      ],
    },
  ];
  const { notes, unreadable } = await new AppleNotesSource(1000, () => runScript(accounts)).fetchNotes();
  assert.deepEqual(notes.map((n) => [n.id, n.text, n.isHtml]), [["b", "x", false], ["c", "<p>y</p>", true]]);
  assert.deepEqual(unreadable, ["iCloud/NoBodies"]);
});

test("reindex keeps indexed text when a folder's note bodies become unreadable", async () => {
  let folder: unknown = fakeFolder("Work", ["a"]);
  const repo = new NotesRepo(openDatabase(":memory:"));
  const source = new AppleNotesSource(1000, () => runScript([{ name: () => "iCloud", folders: () => [folder] }]));
  const indexer = await buildIndexer(source, repo);
  await indexer.reindex();

  folder = bodyFolder("Work", ["a"], fail, fail);
  for (const full of [false, true]) {
    const stats = await indexer.reindex({ full });
    assert.equal(repo.getStoredNote("a")?.text, "x", `full: ${full}`);
    assert.deepEqual(stats.unreadableFolders, ["iCloud/Work"]);
  }
});

test("the JXA script falls back to the body of single notes and reports those with neither", async () => {
  const folder = bodyFolder("Mixed", ["a", "b", "c", "d"], () => ["x", null, null, ""], () => ["<p>a</p>", "<p>b</p>", null, null]);
  const noBodies = bodyFolder("NoBodies", ["e", "f"], () => ["y", null], fail);
  const { notes, unreadable, unreadableNotes } = await new AppleNotesSource(1000, () =>
    runScript([{ name: () => "iCloud", folders: () => [folder, noBodies] }]),
  ).fetchNotes();
  assert.deepEqual(
    notes.map((n) => [n.id, n.text, n.isHtml]),
    [["a", "x", false], ["b", "<p>b</p>", true], ["d", "", false], ["e", "y", false]],
  );
  assert.deepEqual(unreadableNotes, ["c", "f"]);
  assert.deepEqual(unreadable, []);
});

test("reindex keeps a note that becomes unreadable and still prunes deleted ones", async () => {
  let folder: unknown = fakeFolder("Work", ["a", "b", "gone"]);
  const repo = new NotesRepo(openDatabase(":memory:"));
  const source = new AppleNotesSource(1000, () => runScript([{ name: () => "iCloud", folders: () => [folder] }]));
  const indexer = await buildIndexer(source, repo);
  await indexer.reindex();

  folder = bodyFolder("Work", ["a", "b", "new"], () => [null, "x", null], () => [null, null, null]);
  for (const full of [false, true]) {
    const stats = await indexer.reindex({ full });
    assert.equal(repo.getStoredNote("a")?.text, "x", `full: ${full}`);
    assert.equal(repo.getStoredNote("new"), undefined);
    assert.equal(stats.unreadableNotes, 2);
    assert.equal(stats.removed, full ? 1 : 0);
  }
  assert.deepEqual([...repo.allIds()], ["a", "b"]);
});

/** A folder of notes that share one text, where `locked` says which are password-protected. */
function lockableFolder(ids: string[], text: string, locked: () => unknown) {
  const folder = bodyFolder("Work", ids, () => ids.map(() => text), () => ids.map(() => text));
  return { ...folder, notes: { ...folder.notes, passwordProtected: locked } };
}

test("the JXA script returns locked notes by title only, even while they can be read", async () => {
  const folders = [
    lockableFolder(["a", "b"], "secret", () => [true, false]),
    lockableFolder(["c", "d"], "", () => [true, false]),
    lockableFolder(["e"], "secret", fail),
  ];
  const { notes, unreadable, unreadableNotes } = await new AppleNotesSource(1000, () =>
    runScript([{ name: () => "iCloud", folders: () => folders }]),
  ).fetchNotes();
  assert.deepEqual(
    notes.map((n) => [n.id, n.title, n.text, n.locked]),
    [["a", "t", "", true], ["b", "t", "secret", false], ["c", "t", "", true], ["d", "t", "", false]],
  );
  assert.deepEqual(unreadableNotes, []);
  assert.deepEqual(unreadable, ["iCloud/Work"]);
});

test("reindex removes a note's text from the index file once the note is locked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notes-locked-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "index.db");
  const secret = "xyzzy-secret #hidden";
  let folder = lockableFolder(["a"], secret, () => [false]);
  const db = openDatabase(file);
  const repo = new NotesRepo(db);
  const source = new AppleNotesSource(1000, () => runScript([{ name: () => "iCloud", folders: () => [folder] }]));
  const indexer = await buildIndexer(source, repo);
  assert.equal((await indexer.reindex()).lockedNotes, 0);
  assert.equal(repo.getStoredNote("a")?.text, secret);

  folder = lockableFolder(["a"], "", () => [true]);
  const stats = await indexer.reindex();
  assert.deepEqual([stats.lockedNotes, stats.updated, stats.unreadableNotes], [1, 1, 0]);
  const stored = repo.getStoredNote("a");
  assert.deepEqual([stored?.title, stored?.text, stored?.snippet, stored?.tags], ["t", "", "", []]);
  // Gone at once, not only when the last server using the index closes it.
  for (const path of [file, `${file}-wal`]) {
    assert.equal(readFileSync(path).includes("xyzzy"), false, path);
  }
  assert.equal((await indexer.reindex()).unchanged, 1);
  db.close();
  assert.equal(readFileSync(file).includes("xyzzy"), false);
});

test("reindex removes a locked note's text even if its folder's contents cannot be read", async () => {
  const noContents = (ids: string[], locked: boolean[]) => {
    const folder = lockableFolder(ids, "", () => locked);
    return { ...folder, notes: { ...folder.notes, plaintext: fail, body: fail } };
  };
  let folders: unknown[] = [fakeFolder("Work", ["a", "b"]), fakeFolder("Work", ["c"])];
  const repo = new NotesRepo(openDatabase(":memory:"));
  const source = new AppleNotesSource(1000, () => runScript([{ name: () => "iCloud", folders: () => folders }]));
  const indexer = await buildIndexer(source, repo);
  await indexer.reindex();

  // The second folder holds only locked notes, so nothing in it went unread.
  folders = [noContents(["a", "b"], [true, false]), noContents(["c"], [true])];
  const stats = await indexer.reindex({ full: true });
  assert.deepEqual(["a", "b", "c"].map((id) => repo.getStoredNote(id)?.text), ["", "x", ""]);
  assert.deepEqual(stats.unreadableFolders, ["iCloud/Work"]);
  assert.deepEqual([stats.lockedNotes, stats.unreadableNotes, stats.removed], [2, 0, 0]);
});

test("each note is read once, under its real folder rather than a smart folder", async () => {
  const withId = (id: string, folder: ReturnType<typeof fakeFolder>, containerId = id) => ({
    ...folder,
    id: () => id,
    notes: { ...folder.notes, container: () => folder.notes.id().map(() => ({ id: () => containerId })) },
  });
  const food = withId("f1", fakeFolder("Food", ["a", "b"]));
  const parent = withId("f2", fakeFolder("Parent", ["c"], { folders: () => [food] }));
  const smart = withId("f3", fakeFolder("Smart", ["a", "b"]), "f1");
  // Notes lists nested folders at the top level too. An unreadable smart folder loses nothing.
  const smartNoBodies = { ...smart, id: () => "f4", notes: { ...smart.notes, plaintext: fail, body: fail } };
  const accounts = [{ name: () => "iCloud", folders: () => [parent, smart, food, smartNoBodies] }];
  const source = new AppleNotesSource(1000, () => runScript(accounts));

  const { notes, unreadable } = await source.fetchNotes();
  assert.deepEqual(notes.map((n) => [n.id, n.folder]), [["c", "Parent"], ["a", "Food"], ["b", "Food"]]);
  assert.deepEqual(unreadable, []);

  const indexer = await buildIndexer(source);
  assert.equal((await indexer.reindex()).added, 3);
  const again = await indexer.reindex();
  assert.deepEqual([again.updated, again.unchanged], [0, 3]);
});

test("fetchNotes rejects empty output instead of reporting an empty library", async () => {
  await assert.rejects(new AppleNotesSource(1000, async () => "").fetchNotes(), /parse/);
});
