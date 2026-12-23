import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HashingEmbeddingProvider } from "../src/embeddings/hashing.js";
import { TransformersEmbeddingProvider } from "../src/embeddings/transformers.js";

/** Give a provider a fake loaded session so no model or network is needed. */
function withFakeSession(opts: { onEmbed?: () => Promise<void> } = {}) {
  const provider = new TransformersEmbeddingProvider("fake/model");
  const log: string[] = [];
  const extractor = Object.assign(
    async (batch: string[]) => {
      log.push("embed:start");
      await opts.onEmbed?.();
      log.push("embed:end");
      return { tolist: () => batch.map(() => [1, 0]) };
    },
    {
      dispose: async () => {
        log.push("dispose");
      },
    },
  );
  (provider as unknown as { extractor: unknown }).extractor = extractor;
  return { provider, log };
}

test("transformers dispose releases the session once and is idempotent", async () => {
  const { provider, log } = withFakeSession();
  await Promise.all([provider.dispose(), provider.dispose()]);
  await provider.dispose();
  assert.deepEqual(log, ["dispose"]);
});

test("transformers dispose waits for an in-flight embed", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { provider, log } = withFakeSession({ onEmbed: () => gate });
  const embedding = provider.embed(["a"]);
  const disposing = provider.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(log, ["embed:start"], "must not dispose under a running embed");
  release();
  await Promise.all([embedding, disposing]);
  assert.deepEqual(log, ["embed:start", "embed:end", "dispose"]);
});

test("transformers embed after dispose rejects instead of reloading", async () => {
  const { provider } = withFakeSession();
  await provider.dispose();
  await assert.rejects(provider.embed(["a"]), /disposed/);
  await assert.rejects(provider.init(), /disposed/);
});

test("dispose before any model load is a no-op", async () => {
  await new TransformersEmbeddingProvider("fake/model").dispose();
  await new HashingEmbeddingProvider().dispose();
});

function runServer(): Promise<{
  child: ReturnType<typeof spawn>;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "notes-shutdown-"));
  const child = spawn(process.execPath, [join(import.meta.dirname, "../src/index.js")], {
    env: {
      ...process.env,
      EMBEDDINGS_PROVIDER: "hash",
      APPLE_NOTES_MCP_DB: join(dir, "index.db"),
      APPLE_NOTES_MCP_INDEX_ON_START: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    child.on("exit", (code, signal) => r({ code, signal })),
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server never became ready: ${err}`)), 15_000);
    const poll = setInterval(() => {
      if (err.includes("ready on stdio")) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve({ child, stdout: () => out, stderr: () => err, exited });
      }
    }, 20);
  });
}

for (const how of ["SIGINT", "SIGTERM", "stdin close"] as const) {
  test(`server exits 0 with clean stdout on ${how}`, async () => {
    const s = await runServer();
    if (how === "stdin close") s.child.stdin!.end();
    else s.child.kill(how);
    const { code, signal } = await s.exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(s.stdout(), "", "stdout is reserved for MCP JSON-RPC");
  });
}
