import type { RawNote } from "../types.js";

/** Options accepted by a notes source when fetching. */
export interface FetchOptions {
  /** Cap on the number of notes to return (0/undefined = unlimited). */
  limit?: number;
}

/** What a fetch returned, and what it could not read. */
export interface FetchResult {
  notes: RawNote[];
  /** Folders or accounts that failed to read; their notes may be missing from `notes`. */
  unreadable: string[];
  /** Ids of single notes whose text could not be read. They are not in `notes`. */
  unreadableNotes: string[];
}

/**
 * Abstraction over "somewhere notes come from". The real implementation reads
 * Apple Notes via osascript; tests inject an in-memory fake.
 */
export interface NotesSource {
  /** Human-readable name of the source, for diagnostics. */
  readonly name: string;
  /** Fetch all available notes (optionally capped). */
  fetchNotes(options?: FetchOptions): Promise<FetchResult>;
}
