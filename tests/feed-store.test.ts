import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FeedStore, type FeedRoot, type FeedStorage } from '../modules/feed-store';
import { jsonBytes } from '../shared/limits';
import type { CaptureContext, PostSnapshot } from '../shared/types';

function memoryStorage(): FeedStorage & { peek: () => FeedRoot | null } {
  let stored: FeedRoot | null = null;
  return {
    async get() {
      return stored ? structuredClone(stored) : null;
    },
    async set(root) {
      stored = structuredClone(root);
    },
    async getBytesInUse() {
      return stored ? jsonBytes(stored) : 0;
    },
    peek() {
      return stored;
    },
  };
}

function makeContext(overrides: Partial<CaptureContext> = {}): CaptureContext {
  return {
    contextId: 'ctx-1',
    status: 'active',
    browserSessionId: 'session-1',
    tabId: 10,
    documentId: 'doc-1',
    pageInstanceId: 'page-1',
    viewSequence: 1,
    accountKey: 'handle:alice',
    routeKey: 'home:for-you',
    deleteEpochAtStart: 0,
    ...overrides,
  };
}

function makePost(id: string, text = `Post ${id}`): PostSnapshot {
  return {
    postId: id,
    permalink: `https://x.com/alice/status/${id}`,
    authorHandle: 'alice',
    authorName: 'Alice',
    avatarUrl: null,
    text,
    textState: 'full',
    postedAt: 1_700_000_000_000,
    media: [],
    quote: null,
    truncatedByLimit: false,
  };
}

describe('FeedStore state machine', () => {
  it('truncates forward branch on committed refresh from older batch and preserves branch on cancel/timeout', async () => {
    const storage = memoryStorage();
    const store = new FeedStore(storage);
    const ctx = makeContext();

    // Batch A
    let state = await store.attachLive(ctx, 'root-1', [makePost('1')], 0);
    assert.equal(state.batches.length, 1);
    const batchA = state.batches[0]!.batchId;

    // Refresh -> Batch B
    state = await store.prepareRefresh(ctx, 'op-1', batchA, state.revision);
    state = await store.claimRefresh(ctx, 'op-1', 'root-1');
    state = await store.commitRefresh(ctx, 'op-1', 'root-1', [makePost('2')], 0);
    // Idempotent retry with same operationId returns identical batch list
    const duplicate = await store.commitRefresh(ctx, 'op-1', 'root-1', [makePost('2')], 0);
    assert.equal(duplicate.batches.length, 2);
    const batchB = state.batches[1]!.batchId;

    // Refresh -> Batch C
    state = await store.prepareRefresh(ctx, 'op-2', batchB, state.revision);
    state = await store.claimRefresh(ctx, 'op-2', 'root-1');
    state = await store.commitRefresh(ctx, 'op-2', 'root-1', [makePost('3')], 0);
    assert.equal(state.batches.length, 3);
    const batchC = state.batches[2]!.batchId;

    // Move back to B ([A, B, C] @ B)
    state = await store.move(ctx, state.revision, batchB, 240);
    assert.equal(state.cursor, 1);

    // Failed/cancelled refresh from B preserves [A, B, C] @ B
    state = await store.prepareRefresh(ctx, 'op-cancel', batchB, state.revision);
    state = await store.cancelRefresh(ctx, 'op-cancel');
    assert.deepEqual(state.batches.map((batch) => batch.batchId), [batchA, batchB, batchC]);
    assert.equal(state.cursor, 1);

    // Committed refresh from B truncates C -> [A, B, D] @ D
    state = await store.prepareRefresh(ctx, 'op-3', batchB, state.revision);
    state = await store.claimRefresh(ctx, 'op-3', 'root-1');
    state = await store.commitRefresh(ctx, 'op-3', 'root-1', [makePost('4')], 0);
    assert.equal(state.batches.length, 3);
    assert.equal(state.batches[0]!.batchId, batchA);
    assert.equal(state.batches[1]!.batchId, batchB);
    assert.notEqual(state.batches[2]!.batchId, batchC);
    assert.equal(state.cursor, 2);
  });

  it('expires timed-out pending refresh via expirePending and reports affected tabIds', async () => {
    const storage = memoryStorage();
    const store = new FeedStore(storage);
    const ctx = makeContext({ tabId: 42 });

    let state = await store.attachLive(ctx, 'root-1', [makePost('10')], 0);
    state = await store.prepareRefresh(ctx, 'op-timeout', state.batches[0]!.batchId, state.revision);

    // Not expired yet
    assert.deepEqual(await store.expirePending(), []);

    // Force pendingRefresh expiration in storage
    const raw = storage.peek()!;
    raw.timelines['42:handle:alice']!.pendingRefresh!.expiresAt = Date.now() - 1;
    await storage.set(raw);

    assert.deepEqual(await store.expirePending(), [42]);
    const after = await store.get(ctx);
    assert.equal(after.pendingRefresh, null);
  });

  it('evicts oldest unselected batches beyond 20 and preserves cursor by batchId', async () => {
    const storage = memoryStorage();
    const store = new FeedStore(storage);
    const ctx = makeContext();

    let state = await store.attachLive(ctx, 'root-0', [makePost('1')], 0);
    for (let index = 1; index < 22; index++) {
      state = await store.attachLive(ctx, `root-${index}`, [makePost(String(index + 1))], 0);
    }
    assert.equal(state.batches.length, 20);
    assert.equal(state.batches[0]!.items[0]!.postId, '3');

    const selectedId = state.batches[5]!.batchId;
    state = await store.move(ctx, state.revision, selectedId, 120);
    assert.equal(state.batches[state.cursor]!.batchId, selectedId);
  });
});
