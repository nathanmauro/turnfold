/**
 * A row's last activity may be stamped a little after the write that holds it, or a clock may
 * have moved: a candidate this much older than the cut is still read.
 */
const MTIME_SLACK_MS = 5 * 60_000;

interface Ranked<R> {
  readonly row: R;
  readonly at: number;
}

/**
 * The `limit` most recently active of `candidates`, which come newest mtime first, each turned
 * into a row by `summarize` (null when it is not listed). Rows come back newest first.
 *
 * A file's mtime is when it was last written, and a session's last activity is stamped on a row
 * it wrote, so the mtime is never much earlier than the activity. Once a candidate's mtime is
 * older than the limit-th activity found so far, no later candidate can be more recent, and the
 * scan stops. Taking the first `limit` by mtime instead misses a session that was active after
 * another file was touched by something that is not activity, such as a generated title.
 */
export function mostRecentlyActive<
  C extends { readonly mtimeMs: number },
  R extends { readonly lastActivityAtMs: number | null },
>(candidates: readonly C[], limit: number, summarize: (candidate: C) => R | null): R[] {
  const kept: Ranked<R>[] = [];

  if (limit < 1) {
    return [];
  }

  for (const candidate of candidates) {
    const cut = kept.length >= limit ? kept[limit - 1].at : Number.NEGATIVE_INFINITY;

    if (candidate.mtimeMs + MTIME_SLACK_MS < cut) {
      break;
    }

    const row = summarize(candidate);

    if (row === null) {
      continue;
    }

    // A session with no stamped activity ranks by its file's mtime, which bounds it.
    insertRanked(kept, { row, at: row.lastActivityAtMs ?? candidate.mtimeMs }, limit);
  }

  return kept.map((entry) => entry.row);
}

/** Puts `entry` in place in `kept`, newest first, and keeps no more than `limit`. */
function insertRanked<R>(kept: Ranked<R>[], entry: Ranked<R>, limit: number): void {
  const at = kept.findIndex((other) => other.at < entry.at);

  kept.splice(at === -1 ? kept.length : at, 0, entry);

  if (kept.length > limit) {
    kept.length = limit;
  }
}
