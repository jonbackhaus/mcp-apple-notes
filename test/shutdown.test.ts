import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

function runServer(
  opts: { stub?: string; indexOnStart?: boolean; ready?: string } = {},
): Promise<{
  child: ReturnType<typeof spawn>;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "notes-shutdown-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.stub) {
    // Stub osascript first on PATH so no real Notes app is touched.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "osascript"), `#!/bin/sh\n${opts.stub}\n`);
    chmodSync(join(bin, "osascript"), 0o755);
    env.PATH = `${bin}:${process.env.PATH}`;
  }
  const child = spawn(process.execPath, [join(import.meta.dirname, "../src/index.js")], {
    env: {
      ...env,
      EMBEDDINGS_PROVIDER: "hash",
      APPLE_NOTES_MCP_DB: join(dir, "index.db"),
      APPLE_NOTES_MCP_INDEX_ON_START: opts.indexOnStart ? "1" : "0",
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
      if (err.includes(opts.ready ?? "ready on stdio")) {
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

test("SIGTERM during a slow osascript read kills it and exits 0 well inside the grace period", async () => {
  const s = await runServer({
    stub: "exec sleep 25",
    indexOnStart: true,
    ready: "Reading notes from Apple Notes via osascript",
  });
  const started = Date.now();
  s.child.kill("SIGTERM");
  const { code, signal } = await s.exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 8_000, "must not fall through to the 10s fallback");
  assert.equal(s.stdout(), "");
});

test("closing stdin lets an in-flight reindex_notes call finish and reply", async () => {
  const s = await runServer({ stub: "sleep 1; echo '{\"notes\":[],\"unreadable\":[],\"unreadableNotes\":[]}'" });
  const send = (m: object) => s.child.stdin!.write(`${JSON.stringify(m)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reindex_notes", arguments: {} } });
  await new Promise((r) => setTimeout(r, 300));
  s.child.stdin!.end();
  const { code, signal } = await s.exited;
  assert.equal(signal, null);
  assert.equal(code, 0);
  const reply = s
    .stdout()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((m) => m.id === 2);
  assert.ok(reply, "the in-flight call must get its reply");
  assert.notEqual(reply.result?.isError, true, JSON.stringify(reply));
  assert.doesNotMatch(s.stderr(), /disposed/);
});
