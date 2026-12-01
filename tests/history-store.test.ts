import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HistoryStore } from '../modules/history-store';
import { HISTORY_BUDGET, RETENTION_MS } from '../shared/limits';
import type { AccountKey, CaptureEvent, PostSnapshot } from '../shared/types';

let dbCounter = 0;

function nextStore(): HistoryStore {
  dbCounter += 1;
  return new HistoryStore(`xplus-test-${dbCounter}`);
}

function makeSnapshot(postId: string, overrides: Partial<PostSnapshot> = {}): PostSnapshot {
  return {
    postId,
    permalink: `https://x.com/bob/status/${postId}`,
    authorHandle: 'bob',
    authorName: 'Bob',
    avatarUrl: null,
    text: `Content for post ${postId}`,
    textState: 'full',
    postedAt: 1_700_000_000_000,
    media: [],
    quote: null,
    truncatedByLimit: false,
    ...overrides,
  };
}

function makeEvent(contextId: string, postId: string, observedAt: number, overrides: Partial<CaptureEvent> = {}): CaptureEvent {
  return {
    kind: 'observe',
    contextId,
    episodeId: `${contextId}:${postId}`,
    observedAt,
    contentObservedAt: observedAt,
    snapshot: makeSnapshot(postId),
    ...overrides,
  };
}

describe('HistoryStore', () => {
  it('excludes expired records from query, stats bytes/count, and notifies only affected accounts on cleanup', async () => {
    const store = nextStore();
    await store.initialize('sess-1', [1]);
    const ctx = await store.openCapture({
      tabId: 1,
      documentId: 'doc-1',
      browserSessionId: 'sess-1',
      pageInstanceId: 'page-1',
      viewSequence: 1,
      accountKey: 'handle:alice',
      routeKey: 'home:for-you',
    });

    const freshTime = Date.now() - 1_000;
    await store.ingest(1, 'doc-1', 'sess-1', [
      makeEvent(ctx.contextId, '101', freshTime),
      makeEvent(ctx.contextId, '102', freshTime - 2_000),
    ]);

    const fullStats = await store.stats();
    assert.equal(fullStats.recordCount, 2);
    assert.ok(fullStats.estimatedBytes > 0);

    // Age record 102 past the 90-day cutoff directly in IDB to simulate passage of time before alarm runs
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(`xplus-test-${dbCounter}`);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['history'], 'readwrite');
      const history = tx.objectStore('history');
      const getReq = history.get(['handle:alice', '102']);
      getReq.onsuccess = () => {
        const record = getReq.result;
        record.lastSeenAt = Date.now() - RETENTION_MS - 5_000;
        history.put(record);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();

    // Before physical cleanup: stats() must exclude both expired count AND expired bytes
    const beforeCleanupStats = await store.stats();
    assert.equal(beforeCleanupStats.recordCount, 1);
    assert.ok(beforeCleanupStats.estimatedBytes < fullStats.estimatedBytes);
    assert.ok(beforeCleanupStats.estimatedBytes > 0);

    // Query immediately excludes expired record
    const queried = await store.query({ accountKey: 'handle:alice', keywords: '' });
    assert.equal(queried.total, 1);
    assert.deepEqual(queried.records.map((r) => r.postId), ['101']);

    // Physical cleanup notifies only handle:alice once, then 0 on subsequent no-op run
    const changed: AccountKey[] = [];
    const deletedCount = await store.cleanup((key) => changed.push(key));
    assert.equal(deletedCount, 1);
    assert.deepEqual(changed, ['handle:alice']);

    const secondChanged: AccountKey[] = [];
    const secondDeleted = await store.cleanup((key) => secondChanged.push(key));
    assert.equal(secondDeleted, 0);
    assert.deepEqual(secondChanged, []);
  });

  it('enforces delete fences within the same visit and allows re-recording on a new visit', async () => {
    const store = nextStore();
    await store.initialize('sess-1', [1]);
    const visit1 = await store.openCapture({
      tabId: 1,
      documentId: 'doc-1',
      browserSessionId: 'sess-1',
      pageInstanceId: 'page-1',
      viewSequence: 1,
      accountKey: 'handle:alice',
      routeKey: 'detail:500',
    });

    const now = Date.now();
    const first = await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(visit1.contextId, '500', now)]);
    assert.equal(first[0]?.accepted, true);

    // Partial enrich never overwrites already-saved full text
    await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(visit1.contextId, '500', now, {
      kind: 'enrich',
      contentObservedAt: now + 500,
      snapshot: makeSnapshot('500', { text: 'Trunc', textState: 'partial' }),
    })]);
    const preserved = await store.query({ accountKey: 'handle:alice', keywords: '' });
    assert.equal(preserved.records[0]?.snapshot.text, 'Content for post 500');

    // Delete post 500
    const del = await store.deleteRecords('handle:alice', preserved.deleteEpoch, ['500']);
    assert.equal(del.deleted, 1);

    // Same visit cannot resurrect deleted record
    const blocked = await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(visit1.contextId, '500', now + 1_000)]);
    assert.equal(blocked[0]?.accepted, false);
    assert.equal(blocked[0]?.code, 'DELETED_IN_THIS_VISIT');

    // New visit acquires updated deleteEpoch and can record post 500 again
    const visit2 = await store.openCapture({
      tabId: 1,
      documentId: 'doc-1',
      browserSessionId: 'sess-1',
      pageInstanceId: 'page-1',
      viewSequence: 2,
      accountKey: 'handle:alice',
      routeKey: 'detail:500',
    });
    const allowed = await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(visit2.contextId, '500', now + 2_000)]);
    assert.equal(allowed[0]?.accepted, true);

    // Export produces metadata header + 1 JSONL record
    const chunks: string[] = [];
    const exported = await store.exportAccount('handle:alice', (chunk) => chunks.push(chunk));
    assert.equal(exported.count, 1);
    const lines = chunks.join('').trim().split('\n');
    assert.equal(lines.length, 2);
  });

  it('reclaims uncleaned expired records automatically before failing with STORAGE_FULL on ingest', async () => {
    const store = nextStore();
    await store.initialize('sess-1', [1]);
    const ctx = await store.openCapture({
      tabId: 1,
      documentId: 'doc-1',
      browserSessionId: 'sess-1',
      pageInstanceId: 'page-1',
      viewSequence: 1,
      accountKey: 'handle:alice',
      routeKey: 'detail:900',
    });

    const now = Date.now();
    await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(ctx.contextId, '899', now - 5_000)]);

    // Simulate expired record occupying budget right up to HISTORY_BUDGET
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(`xplus-test-${dbCounter}`);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['history', 'meta'], 'readwrite');
      const history = tx.objectStore('history');
      const getReq = history.get(['handle:alice', '899']);
      getReq.onsuccess = () => {
        const record = getReq.result;
        record.lastSeenAt = now - RETENTION_MS - 10_000;
        record.estimatedBytes = HISTORY_BUDGET - 10;
        history.put(record);
      };
      tx.objectStore('meta').put({ key: 'stats', estimatedBytes: HISTORY_BUDGET - 10, recordCount: 1 });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();

    // Ingesting 900 hits budget -> triggers automatic cleanup of expired 899 -> succeeds
    const res = await store.ingest(1, 'doc-1', 'sess-1', [makeEvent(ctx.contextId, '900', now)]);
    assert.equal(res[0]?.accepted, true);
    const queried = await store.query({ accountKey: 'handle:alice', keywords: '' });
    assert.deepEqual(queried.records.map((r) => r.postId), ['900']);
  });
});
