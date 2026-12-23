import { rm } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { logger } from "../logger.js";

/**
 * Path of the model file ONNX Runtime rejected as empty or truncated, or null
 * if the error is anything else. transformers.js treats any existing file as a
 * valid cache entry, so an interrupted download otherwise fails on every start.
 */
export function corruptModelPath(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err);
  const match =
    /Load model from (.+?) failed:.*(?:Protobuf parsing failed|ModelProto does not have a graph)/s.exec(
      message,
    );
  return match ? match[1]! : null;
}

/**
 * Run `load`; if it fails on a corrupt model file inside `cacheDir`, delete
 * that file and call `reload` once so it is downloaded again. Files outside the
 * cache (e.g. a user's own local model) are never deleted.
 */
export async function loadWithCacheRecovery<T>(
  load: () => Promise<T>,
  reload: () => Promise<T>,
  cacheDir: string | null | undefined,
): Promise<T> {
  try {
    return await load();
  } catch (err) {
    const path = corruptModelPath(err);
    if (!path) throw err;
    if (!cacheDir || !isInside(cacheDir, path)) throw corruptModelError(path, err);

    logger.warn("Cached embedding model is corrupt; deleting it and downloading again", { path });
    try {
      await rm(path, { force: true });
      return await reload();
    } catch (retryErr) {
      throw corruptModelError(path, retryErr);
    }
  }
}

function isInside(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function corruptModelError(path: string, cause: unknown): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Embedding model file is corrupt (empty or truncated): ${path}. ` +
      `Delete it if it still exists, check your network connection, and restart to download it again. ` +
      `Last error: ${reason}`,
    { cause },
  );
}
