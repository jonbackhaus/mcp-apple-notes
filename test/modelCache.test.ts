import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { corruptModelPath, loadWithCacheRecovery } from "../src/embeddings/modelCache.js";

// Messages as emitted by onnxruntime-node for truncated and 0-byte files.
const truncated = (path: string) =>
  new Error(`Load model from ${path} failed:Protobuf parsing failed.`);
const empty = (path: string) =>
  new Error(
    `Load model from ${path} failed:/onnxruntime/core/graph/model.cc:165 ` +
      `onnxruntime::Model::Model(onnx::ModelProto &&) ModelProto does not have a graph.\n`,
  );

function tempModel(t: TestContext): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "model cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "model.onnx");
  writeFileSync(path, "");
  return { dir, path };
}

test("corruptModelPath recognizes only corrupt-file errors", () => {
  assert.equal(corruptModelPath(truncated("/a b/model.onnx")), "/a b/model.onnx");
  assert.equal(corruptModelPath(empty("/a/model.onnx")), "/a/model.onnx");
  assert.equal(corruptModelPath(new Error("fetch failed")), null);
  assert.equal(
    corruptModelPath(new Error("Load model from /a/model.onnx failed:Unsupported IR version")),
    null,
  );
});

const unexpectedReload = () => assert.fail("reload must not run");

for (const [name, makeError] of Object.entries({ truncated, empty })) {
  test(`${name} cached model is deleted before reloading`, async (t) => {
    const { dir, path } = tempModel(t);
    const result = await loadWithCacheRecovery(
      () => Promise.reject(makeError(path)),
      async () => {
        assert.equal(existsSync(path), false);
        return "reloaded";
      },
      dir,
    );
    assert.equal(result, "reloaded");
  });
}

test("failed re-download reports the corrupt path and the reason", async (t) => {
  const { dir, path } = tempModel(t);
  await assert.rejects(
    loadWithCacheRecovery(
      () => Promise.reject(truncated(path)),
      () => Promise.reject(new Error("fetch failed")),
      dir,
    ),
    (err: Error) => err.message.includes(path) && err.message.includes("fetch failed"),
  );
});

test("corrupt model outside the cache is reported but not deleted", async (t) => {
  const { dir, path } = tempModel(t);
  await assert.rejects(
    loadWithCacheRecovery(
      () => Promise.reject(truncated(path)),
      unexpectedReload,
      join(dir, "other"),
    ),
    (err: Error) => err.message.includes(path),
  );
  assert.ok(existsSync(path));
});

test("unrelated errors pass through without touching the cache", async (t) => {
  const { dir, path } = tempModel(t);
  const original = new Error("fetch failed");
  await assert.rejects(
    loadWithCacheRecovery(() => Promise.reject(original), unexpectedReload, dir),
    (err) => err === original,
  );
  assert.ok(existsSync(path));
});
