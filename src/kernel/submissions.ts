import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  type Cursor,
  type EntryId,
  type Harness,
  type Page,
  ROOT_CONVERSATION_ID,
  type Storage,
  type SubmissionRecord,
} from "@earendil-works/pi-durable";

/** Every item of a paged scan, in scan order. */
export async function scanAll<T>(scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await scan(cursor);
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return items;
}

export type SubmissionIndex = {
  /** The `requestId` of the input submission that created `entryId`, if known. */
  requestId(entryId: EntryId): string | undefined;
  /** Whether `entryId` has a recorded input submission in the index. */
  has(entryId: EntryId): boolean;
  /** Re-scans root submissions once for any of `entryIds` not yet seen in the index. */
  ensure(entryIds: readonly EntryId[]): Promise<void>;
  /** The `requestId` of the newest known input submission at or before `entryId`, if any. */
  latestRequestIdAtOrBefore(entryId: EntryId): string | undefined;
  stop(): void;
};

/**
 * Tracks all root input submissions (`entryId -> requestId`) via one initial scan plus `observeCommits`, shared across
 * `watchSources`, `watchReplies`, `history`, and `job_start`.
 */
export async function createSubmissionIndex(harness: Harness, storage: Storage): Promise<SubmissionIndex> {
  const requestIds = new Map<EntryId, string | undefined>();
  const scanned = new Set<EntryId>();
  const record = (s: SubmissionRecord) => {
    if (s.type === "input" && s.entry !== undefined) requestIds.set(s.entry, s.requestId);
  };
  let scanning: Promise<void> | undefined;
  const scan = () => {
    if (scanning !== undefined) return scanning;
    scanning = scanAll((cursor) =>
      storage.scanSubmissions({ conversationId: ROOT_CONVERSATION_ID }, 500, cursor, ctx),
    )
      .then((submissions) => submissions.forEach(record))
      .finally(() => {
        scanning = undefined;
      });
    return scanning;
  };
  const unsubscribe = harness.observeCommits({ advance: ({ changes }) => {
    for (const change of changes) {
      if (change.type === "submission" && change.value.conversationId === ROOT_CONVERSATION_ID) record(change.value);
    }
  }, end: () => {} }).detach;
  try {
    await scan();
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return {
    requestId: (entryId) => requestIds.get(entryId),
    has: (entryId) => requestIds.has(entryId),
    async ensure(entryIds) {
      const missing = entryIds.filter((id) => !requestIds.has(id) && !scanned.has(id));
      if (missing.length === 0) return;
      await scan();
      for (const id of missing) scanned.add(id);
    },
    latestRequestIdAtOrBefore(entryId) {
      let bestId: EntryId | undefined;
      for (const id of requestIds.keys()) {
        if (id <= entryId && (bestId === undefined || id > bestId)) bestId = id;
      }
      return bestId === undefined ? undefined : requestIds.get(bestId);
    },
    stop: unsubscribe,
  };
}
