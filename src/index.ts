#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type AppConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { NotesRepo } from "./db/notesRepo.js";
import { createEmbeddingProvider } from "./embeddings/index.js";
import { logger } from "./logger.js";
import { AppleNotesSource, killRunningOsascript } from "./notes/appleNotes.js";
import { Indexer } from "./search/indexer.js";
import { SearchService } from "./search/searchService.js";
import { VectorStore } from "./search/vectorStore.js";
import { createMcpServer, settleInFlight, type AppServices } from "./server.js";

/** Wire up all runtime services against the real Apple Notes source. */
export async function buildServices(config: AppConfig): Promise<AppServices> {
  const db = openDatabase(config.dbPath);
  const repo = new NotesRepo(db);
  const embeddings = await createEmbeddingProvider(config);
  const vectors = new VectorStore(embeddings.dimensions);
  const source = new AppleNotesSource(config.fetchTimeoutMs);
  const indexer = new Indexer(source, repo, embeddings, vectors);
  indexer.loadVectors();
  const search = new SearchService(repo, embeddings, vectors);
  return { repo, embeddings, vectors, indexer, search };
}

async function runReindexCli(config: AppConfig, argv: string[]): Promise<void> {
  const full = argv.includes("--full");
  const limitFlag = argv.indexOf("--limit");
  const limit =
    limitFlag >= 0 && argv[limitFlag + 1] ? Number.parseInt(argv[limitFlag + 1]!, 10) : 0;

  const services = await buildServices(config);
  try {
    const stats = await services.indexer.reindex({
      full,
      limit: Number.isFinite(limit) ? limit : 0,
    });
    // CLI mode: stdout is not an MCP channel here, so printing the report is fine.
    process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
  } finally {
    await services.embeddings.dispose();
  }
}

/** Longest we wait for a graceful shutdown before forcing the process down. */
const SHUTDOWN_GRACE_MS = 10_000;

async function runServer(config: AppConfig): Promise<void> {
  const starting = buildServices(config);
  let server: ReturnType<typeof createMcpServer> | undefined;
  let stopping = false;
  let shutdownPromise: Promise<void> | undefined;

  // Idempotent. Releases the ONNX session, then lets the event loop drain
  // rather than calling process.exit(): onnxruntime-node aborts with
  // "mutex lock failed" when process.exit() runs its native teardown.
  // `abort` (signals) cancels in-flight work at once. Without it (client closed
  // stdin) running tool calls get to finish and reply first.
  const shutdown = (abort = true): Promise<void> => {
    stopping = true;
    if (abort) {
      killRunningOsascript();
      // Makes a running reindex fail at its next embedding batch instead of
      // holding up settleInFlight() until every note is embedded.
      void starting.then((services) => services.embeddings.dispose()).catch(() => undefined);
    }
    shutdownPromise ??= (async () => {
      // Last resort if draining stalls. process.exit() runs native teardown,
      // which is what aborts onnxruntime, so kill children and then die by
      // signal (default handling) instead.
      const force = setTimeout(() => {
        killRunningOsascript();
        setTimeout(() => {
          process.removeAllListeners("SIGTERM");
          process.kill(process.pid, "SIGTERM");
        }, 2_000).unref();
      }, SHUTDOWN_GRACE_MS);
      force.unref();
      try {
        // A signal can arrive while services are still being built.
        const services = await starting.catch(() => undefined);
        await settleInFlight();
        await server?.close();
        await services?.embeddings.dispose();
      } catch (err) {
        logger.warn("Error during shutdown", { error: (err as Error).message });
      }
    })();
    return shutdownPromise;
  };

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void shutdown(true));
  }
  // The client closing stdin ends the session; the SDK transport does not watch for it.
  process.stdin.once("end", () => void shutdown(false));

  try {
    const services = await starting;

    if (config.indexOnStart && !stopping) {
      try {
        await services.indexer.reindex({ full: false });
      } catch (err) {
        logger.warn("Index-on-start failed; continuing with existing index", {
          error: (err as Error).message,
        });
      }
    }
    if (stopping) return shutdown();

    server = createMcpServer(services);
    server.server.onclose = () => void shutdown(false);
    await server.connect(new StdioServerTransport());
    logger.info("apple-notes MCP server ready on stdio", {
      notes: services.repo.count(),
      model: services.embeddings.id,
    });
  } catch (err) {
    await shutdown();
    throw err;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const argv = process.argv.slice(2);

  if (argv[0] === "reindex") {
    await runReindexCli(config, argv.slice(1));
    return;
  }

  await runServer(config);
}

main().catch((err) => {
  logger.error("Fatal error", { error: err instanceof Error ? err.stack ?? err.message : err });
  // Not process.exit(): see runServer. Services are already disposed by here.
  process.exitCode = 1;
});
