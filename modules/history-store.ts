import { AppError } from '../shared/errors';
import {
  HISTORY_BUDGET,
  MESSAGE_BUDGET,
  PAGE_SIZE,
  RETENTION_MS,
  SNAPSHOT_BUDGET,
  jsonBytes,
} from '../shared/limits';
import type {
  AccountKey,
  AccountState,
  CaptureContext,
  CaptureEvent,
  CaptureProposal,
  HistoryQuery,
  HistoryQueryResult,
  HistoryRecord,
  PostSnapshot,
} from '../shared/types';
import { safeWebUrl } from '../shared/url';

interface HistoryStats {
  key: 'stats';
  estimatedBytes: number;
  recordCount: number;
}

interface SessionState {
  key: 'session';
  browserSessionId: string;
}

interface DeleteFence {
  accountKey: AccountKey;
  postId: string;
  epoch: number;
}

type IngestResult = { postId: string; accepted: boolean; code?: string };
type CaptureInput = CaptureProposal & {
  tabId: number;
  documentId: string;
  browserSessionId: string;
};

const HISTORY_WRITES = ['history', 'accounts', 'meta'];
const encoder = new TextEncoder();

function requestValue<Value>(request: IDBRequest<Value>): Promise<Value> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function scan(
  source: IDBObjectStore | IDBIndex,
  range: IDBKeyRange | null,
  direction: IDBCursorDirection,
  visit: (cursor: IDBCursorWithValue) => void | boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = source.openCursor(range, direction);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      try {
        if (visit(cursor) === false) resolve();
        else cursor.continue();
      } catch (error) {
        reject(error);
      }
    };
  });
}

function storageError(error: unknown, code: string): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return new AppError('STORAGE_FULL', '浏览器存储空间不足，请清理或导出历史。');
  }
  return new AppError(code, error instanceof Error ? error.message : '历史存储操作失败。');
}

function requireAccount(accountKey: AccountKey): void {
  if (typeof accountKey !== 'string' || !/^handle:[a-z0-9_]+$/.test(accountKey)) {
    throw new AppError('INVALID_REQUEST', '账号标识无效。');
  }
}

function requireText(value: string): void {
  if (typeof value !== 'string' || !value) {
    throw new AppError('INVALID_REQUEST', '缺少有效标识。');
  }
}

function accountRange(accountKey: AccountKey): IDBKeyRange {
  return IDBKeyRange.bound([accountKey], [accountKey, []]);
}

function emptyAccount(accountKey: AccountKey): AccountState {
  return {
    accountKey,
    displayName: accountKey.slice('handle:'.length),
    deleteEpoch: 0,
    clearEpoch: 0,
    historyRevision: 0,
    estimatedBytes: 0,
    recordCount: 0,
  };
}

async function readAccount(transaction: IDBTransaction, accountKey: AccountKey): Promise<AccountState> {
  const account = await requestValue<AccountState | undefined>(
    transaction.objectStore('accounts').get(accountKey),
  );
  return account ?? emptyAccount(accountKey);
}

async function readStats(transaction: IDBTransaction): Promise<HistoryStats> {
  const stats = await requestValue<HistoryStats | undefined>(transaction.objectStore('meta').get('stats'));
  return stats ?? { key: 'stats', estimatedBytes: 0, recordCount: 0 };
}

function textPrefix(text: string, length: number): string {
  const prefix = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

function limitSnapshot(snapshot: PostSnapshot): PostSnapshot {
  if (jsonBytes(snapshot) <= SNAPSHOT_BUDGET) return snapshot;
  snapshot.truncatedByLimit = true;
  if (snapshot.textState === 'full') snapshot.textState = 'partial';
  const text = snapshot.text;
  const quoteText = snapshot.quote?.text ?? '';
  snapshot.text = '';
  if (snapshot.quote) snapshot.quote.text = '';
  if (jsonBytes(snapshot) > SNAPSHOT_BUDGET) {
    throw new AppError('RECORD_TOO_LARGE', '推文的非正文数据超过单条存储限制。');
  }
  let lower = 0;
  let upper = text.length + quoteText.length;
  while (lower < upper) {
    const length = Math.ceil((lower + upper) / 2);
    snapshot.text = textPrefix(text, length);
    if (snapshot.quote) snapshot.quote.text = textPrefix(quoteText, Math.max(0, length - text.length));
    if (jsonBytes(snapshot) <= SNAPSHOT_BUDGET) lower = length;
    else upper = length - 1;
  }
  snapshot.text = textPrefix(text, lower);
  if (snapshot.quote) snapshot.quote.text = textPrefix(quoteText, Math.max(0, lower - text.length));
  return snapshot;
}

function normalizeSnapshot(input: PostSnapshot): PostSnapshot {
  requireText(input.postId);
  if (
    !safeWebUrl(input.permalink) ||
    typeof input.text !== 'string' ||
    typeof input.authorHandle !== 'string' ||
    typeof input.authorName !== 'string' ||
    !['full', 'partial', 'unknown'].includes(input.textState) ||
    !Array.isArray(input.media) ||
    (input.postedAt !== null && (!Number.isFinite(input.postedAt) || input.postedAt < 0))
  ) {
    throw new AppError('INVALID_REQUEST', '推文内容格式无效。');
  }
  const media: PostSnapshot['media'] = [];
  for (const item of input.media) {
    if (
      item &&
      ['image', 'video', 'unknown'].includes(item.kind) &&
      safeWebUrl(item.previewUrl) &&
      !media.some((existing) => existing.previewUrl === item.previewUrl)
    ) {
      media.push({ kind: item.kind, previewUrl: item.previewUrl });
    }
    if (media.length === 16) break;
  }
  const quote = input.quote;
  if (quote && typeof quote.text !== 'string') {
    throw new AppError('INVALID_REQUEST', '引用推文内容格式无效。');
  }
  return limitSnapshot({
    postId: input.postId,
    permalink: input.permalink,
    authorHandle: input.authorHandle.replace(/^@/, '').toLowerCase(),
    authorName: input.authorName,
    avatarUrl: safeWebUrl(input.avatarUrl),
    text: input.text,
    textState: input.textState,
    postedAt: input.postedAt,
    media,
    quote: quote ? {
      postId: typeof quote.postId === 'string' ? quote.postId : null,
      permalink: safeWebUrl(quote.permalink),
      authorHandle: typeof quote.authorHandle === 'string'
        ? quote.authorHandle.replace(/^@/, '').toLowerCase()
        : null,
      authorName: typeof quote.authorName === 'string' ? quote.authorName : null,
      text: quote.text,
    } : null,
    truncatedByLimit: Boolean(input.truncatedByLimit),
  });
}

function mergeRecord(
  accountKey: AccountKey,
  existing: HistoryRecord | undefined,
  event: CaptureEvent,
  incoming: PostSnapshot,
): HistoryRecord {
  let snapshot = incoming;
  let contentObservedAt = event.contentObservedAt;
  if (existing) {
    snapshot = structuredClone(existing.snapshot);
    contentObservedAt = existing.contentObservedAt;
    if (event.contentObservedAt >= existing.contentObservedAt) {
      const newer = event.contentObservedAt > existing.contentObservedAt;
      if (newer) snapshot.permalink = incoming.permalink;
      if (incoming.authorHandle && (newer || !snapshot.authorHandle)) {
        snapshot.authorHandle = incoming.authorHandle;
      }
      if (incoming.authorName && (newer || !snapshot.authorName)) snapshot.authorName = incoming.authorName;
      if (incoming.avatarUrl && (newer || !snapshot.avatarUrl)) snapshot.avatarUrl = incoming.avatarUrl;
      if (incoming.postedAt !== null && (newer || snapshot.postedAt === null)) {
        snapshot.postedAt = incoming.postedAt;
      }
      const completeUpgrade = snapshot.textState !== 'full' && incoming.textState === 'full';
      const extension = incoming.text.startsWith(snapshot.text) && incoming.text.length > snapshot.text.length;
      const newVersion = newer && event.kind === 'observe';
      const preservesComplete = snapshot.textState !== 'full' || incoming.textState === 'full';
      if (incoming.text && preservesComplete && (completeUpgrade || extension || newVersion || !snapshot.text)) {
        snapshot.text = incoming.text;
        snapshot.textState = incoming.textState;
        snapshot.truncatedByLimit = incoming.truncatedByLimit;
      }
      for (const item of incoming.media) {
        const index = snapshot.media.findIndex((stored) => stored.previewUrl === item.previewUrl);
        if (index >= 0 && newer) snapshot.media[index] = item;
        else if (index < 0 && snapshot.media.length < 16) snapshot.media.push(item);
      }
      if (incoming.quote) {
        if (!snapshot.quote || (newer && incoming.quote.postId && snapshot.quote.postId &&
            incoming.quote.postId !== snapshot.quote.postId)) {
          snapshot.quote = structuredClone(incoming.quote);
        }
        else {
          snapshot.quote.postId = incoming.quote.postId || snapshot.quote.postId;
          snapshot.quote.permalink = incoming.quote.permalink || snapshot.quote.permalink;
          snapshot.quote.authorHandle = incoming.quote.authorHandle || snapshot.quote.authorHandle;
          snapshot.quote.authorName = incoming.quote.authorName || snapshot.quote.authorName;
          if (incoming.quote.text && (
            newVersion ||
            incoming.quote.text.startsWith(snapshot.quote.text) ||
            !snapshot.quote.text
          )) snapshot.quote.text = incoming.quote.text;
        }
      }
      snapshot = limitSnapshot(snapshot);
      contentObservedAt = Math.max(contentObservedAt, event.contentObservedAt);
    }
  }
  const record: HistoryRecord = {
    accountKey,
    postId: incoming.postId,
    snapshot,
    firstSeenAt: existing ? existing.firstSeenAt : event.observedAt,
    lastSeenAt: existing ? existing.lastSeenAt : event.observedAt,
    contentObservedAt,
    estimatedBytes: 0,
  };
  if (existing && event.kind === 'observe') {
    record.firstSeenAt = Math.min(existing.firstSeenAt, event.observedAt);
    record.lastSeenAt = Math.max(existing.lastSeenAt, event.observedAt);
  }
  let bytes = jsonBytes(record);
  while (record.estimatedBytes !== bytes) {
    record.estimatedBytes = bytes;
    bytes = jsonBytes(record);
  }
  return record;
}

async function pruneFences(transaction: IDBTransaction): Promise<void> {
  const captures = await requestValue<CaptureContext[]>(transaction.objectStore('captures').getAll());
  const oldestEpoch = new Map<AccountKey, number>();
  for (const capture of captures) {
    if (capture.status === 'closed') continue;
    oldestEpoch.set(
      capture.accountKey,
      Math.min(oldestEpoch.get(capture.accountKey) ?? Infinity, capture.deleteEpochAtStart),
    );
  }
  await scan(transaction.objectStore('deleteFences'), null, 'next', (cursor) => {
    const fence = cursor.value as DeleteFence;
    if ((oldestEpoch.get(fence.accountKey) ?? Infinity) >= fence.epoch) cursor.delete();
  });
}

export class HistoryStore {
  private databasePromise: Promise<IDBDatabase> | undefined;

  constructor(private readonly databaseName = 'xplus-history') {}

  private database(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;
    this.databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.databaseName, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        const database = request.result;
        const history = database.createObjectStore('history', { keyPath: ['accountKey', 'postId'] });
        history.createIndex('byAccountSeen', ['accountKey', 'lastSeenAt', 'postId']);
        history.createIndex('byAuthorSeen', ['accountKey', 'snapshot.authorHandle', 'lastSeenAt', 'postId']);
        history.createIndex('byLastSeen', 'lastSeenAt');
        database.createObjectStore('accounts', { keyPath: 'accountKey' });
        const captures = database.createObjectStore('captures', { keyPath: 'tabId' });
        captures.createIndex('byAccount', 'accountKey');
        const fences = database.createObjectStore('deleteFences', { keyPath: ['accountKey', 'postId'] });
        fences.createIndex('byAccount', 'accountKey');
        database.createObjectStore('meta', { keyPath: 'key' });
      };
      request.onerror = () => reject(storageError(request.error, 'STORAGE_INIT_FAILED'));
      request.onblocked = () => {
        blocked = true;
        reject(new AppError('STORAGE_INIT_FAILED', '数据库升级被其他连接阻塞，请关闭旧扩展页面后重试。'));
      };
      request.onsuccess = () => {
        const database = request.result;
        if (blocked) {
          database.close();
          return;
        }
        database.onversionchange = () => {
          database.close();
          this.databasePromise = undefined;
        };
        resolve(database);
      };
    }).catch((error: unknown) => {
      this.databasePromise = undefined;
      throw storageError(error, 'STORAGE_INIT_FAILED');
    });
    return this.databasePromise;
  }

  private async transact<Result>(
    stores: string[],
    mode: IDBTransactionMode,
    operation: (transaction: IDBTransaction) => Promise<Result>,
  ): Promise<Result> {
    const database = await this.database();
    return new Promise<Result>((resolve, reject) => {
      const transaction = database.transaction(stores, mode);
      let result: Result;
      let failure: unknown;
      const code = mode === 'readonly' ? 'STORAGE_READ_FAILED' : 'STORAGE_WRITE_FAILED';
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(storageError(failure ?? transaction.error, code));
      transaction.onerror = () => {
        failure ??= transaction.error;
      };
      operation(transaction).then(
        (value) => { result = value; },
        (error: unknown) => {
          failure = error;
          try {
            transaction.abort();
          } catch {
            reject(storageError(error, code));
          }
        },
      );
    });
  }

  async initialize(browserSessionId: string, openTabIds: number[]): Promise<void> {
    requireText(browserSessionId);
    const tabs = new Set(openTabIds);
    await this.transact(['captures', 'deleteFences', 'meta'], 'readwrite', async (transaction) => {
      const meta = transaction.objectStore('meta');
      const session = await requestValue<SessionState | undefined>(meta.get('session'));
      await scan(transaction.objectStore('captures'), null, 'next', (cursor) => {
        const capture = cursor.value as CaptureContext;
        if (!tabs.has(capture.tabId)) {
          cursor.delete();
        } else if (
          session?.browserSessionId !== browserSessionId ||
          capture.browserSessionId !== browserSessionId
        ) {
          cursor.update({ ...capture, status: 'closed' });
        }
      });
      await requestValue(meta.put({ key: 'session', browserSessionId } satisfies SessionState));
      await requestValue(meta.put(await readStats(transaction)));
      await pruneFences(transaction);
    });
    await this.cleanup();
  }

  async openCapture(input: CaptureInput): Promise<CaptureContext> {
    requireAccount(input.accountKey);
    requireText(input.documentId);
    requireText(input.browserSessionId);
    requireText(input.pageInstanceId);
    requireText(input.routeKey);
    if (!Number.isSafeInteger(input.tabId) || input.tabId < 0 ||
        !Number.isSafeInteger(input.viewSequence) || input.viewSequence < 0) {
      throw new AppError('INVALID_REQUEST', '页面访问标识无效。');
    }
    return this.transact(['captures', 'accounts', 'meta'], 'readwrite', async (transaction) => {
      const session = await requestValue<SessionState | undefined>(transaction.objectStore('meta').get('session'));
      if (session?.browserSessionId !== input.browserSessionId) {
        throw new AppError('STALE_CONTEXT', '浏览器会话已经失效。');
      }
      const captures = transaction.objectStore('captures');
      const previous = await requestValue<CaptureContext | undefined>(captures.get(input.tabId));
      if (previous?.documentId === input.documentId) {
        if (previous.pageInstanceId !== input.pageInstanceId || input.viewSequence < previous.viewSequence) {
          throw new AppError('STALE_CONTEXT', '不能为旧页面或重注入脚本建立新访问。');
        }
        if (input.viewSequence === previous.viewSequence) {
          if (previous.status === 'closed' || previous.accountKey !== input.accountKey ||
              previous.routeKey !== input.routeKey) {
            throw new AppError('STALE_CONTEXT', '该访问已经关闭或身份不匹配。');
          }
          return previous;
        }
      }
      const account = await readAccount(transaction, input.accountKey);
      const context: CaptureContext = {
        contextId: crypto.randomUUID(),
        status: 'active',
        browserSessionId: input.browserSessionId,
        tabId: input.tabId,
        documentId: input.documentId,
        pageInstanceId: input.pageInstanceId,
        viewSequence: input.viewSequence,
        accountKey: input.accountKey,
        routeKey: input.routeKey,
        deleteEpochAtStart: account.deleteEpoch,
      };
      await requestValue(transaction.objectStore('accounts').put(account));
      await requestValue(captures.put(context));
      return context;
    });
  }

  async setCaptureStatus(
    tabId: number,
    contextId: string,
    status: 'active' | 'paused' | 'closed',
  ): Promise<CaptureContext> {
    if (!['active', 'paused', 'closed'].includes(status)) {
      throw new AppError('INVALID_REQUEST', '访问状态无效。');
    }
    return this.transact(['captures'], 'readwrite', async (transaction) => {
      const captures = transaction.objectStore('captures');
      const context = await requestValue<CaptureContext | undefined>(captures.get(tabId));
      if (!context || context.contextId !== contextId || (context.status === 'closed' && status !== 'closed')) {
        throw new AppError('STALE_CONTEXT', '访问已失效，不能恢复或修改。');
      }
      context.status = status;
      await requestValue(captures.put(context));
      return context;
    });
  }

  async getCapture(tabId: number): Promise<CaptureContext | null> {
    return this.transact(['captures'], 'readonly', async (transaction) => {
      return await requestValue<CaptureContext | undefined>(transaction.objectStore('captures').get(tabId)) ?? null;
    });
  }

  async getAccountState(accountKey: AccountKey): Promise<AccountState | null> {
    requireAccount(accountKey);
    return this.transact(['accounts'], 'readonly', async (transaction) => {
      return await requestValue<AccountState | undefined>(
        transaction.objectStore('accounts').get(accountKey),
      ) ?? null;
    });
  }

  async closeTab(tabId: number): Promise<void> {
    await this.transact(['captures', 'deleteFences'], 'readwrite', async (transaction) => {
      await requestValue(transaction.objectStore('captures').delete(tabId));
      await pruneFences(transaction);
    });
  }

  async ingest(
    tabId: number,
    documentId: string,
    browserSessionId: string,
    events: CaptureEvent[],
    retriedAfterCleanup = false,
  ): Promise<IngestResult[]> {
    if (events.length > 20 || jsonBytes(events) > MESSAGE_BUDGET) {
      throw new AppError('INVALID_REQUEST', '采集批次超过传输限制。');
    }
    const now = Date.now();
    const cutoff = now - RETENTION_MS;
    try {
      return await this.transact(
        [...HISTORY_WRITES, 'captures', 'deleteFences'],
        'readwrite',
        async (transaction) => {
          const context = await requestValue<CaptureContext | undefined>(transaction.objectStore('captures').get(tabId));
          const session = await requestValue<SessionState | undefined>(transaction.objectStore('meta').get('session'));
          if (!context || context.documentId !== documentId ||
              context.browserSessionId !== browserSessionId || session?.browserSessionId !== browserSessionId ||
              context.status !== 'active') {
            return events.map((event) => ({
              postId: event.snapshot.postId,
              accepted: false,
              code: context?.status === 'paused' ? 'ACCOUNT_UNKNOWN' : 'STALE_CONTEXT',
            }));
          }
          const account = await readAccount(transaction, context.accountKey);
          const stats = await readStats(transaction);
          const history = transaction.objectStore('history');
          const results: IngestResult[] = [];
          let changed = false;
          for (const event of events) {
            const postId = event.snapshot.postId;
            let code: string | undefined;
            if (event.contextId !== context.contextId) code = 'STALE_CONTEXT';
            else if (!['observe', 'enrich'].includes(event.kind) || !event.episodeId ||
                !Number.isFinite(event.observedAt) || event.observedAt < 0 || event.observedAt > now + 60_000 ||
                !Number.isFinite(event.contentObservedAt) || event.contentObservedAt < 0 ||
                event.contentObservedAt > now + 60_000) code = 'INVALID_REQUEST';
            else if (event.kind === 'observe' && event.observedAt <= cutoff) code = 'EXPIRED_EVENT';
            const fence = await requestValue<DeleteFence | undefined>(
              transaction.objectStore('deleteFences').get([context.accountKey, postId]),
            );
            if (!code && context.deleteEpochAtStart < Math.max(account.clearEpoch, fence?.epoch ?? 0)) {
              code = 'DELETED_IN_THIS_VISIT';
            }
            if (code) {
              results.push({ postId, accepted: false, code });
              continue;
            }
            const stored = await requestValue<HistoryRecord | undefined>(history.get([context.accountKey, postId]));
            const existing = stored && stored.lastSeenAt > cutoff ? stored : undefined;
            if (event.kind === 'enrich' && !existing) {
              results.push({ postId, accepted: false, code: 'HISTORY_NOT_FOUND' });
              continue;
            }
            let record: HistoryRecord;
            try {
              record = mergeRecord(context.accountKey, existing, event, normalizeSnapshot(event.snapshot));
            } catch (error) {
              if (!(error instanceof AppError)) throw error;
              results.push({ postId, accepted: false, code: error.code });
              continue;
            }
            if (stored && JSON.stringify(stored) === JSON.stringify(record)) {
              results.push({ postId, accepted: true });
              continue;
            }
            const byteChange = record.estimatedBytes - (stored?.estimatedBytes ?? 0);
            if (byteChange > 0 && stats.estimatedBytes + byteChange > HISTORY_BUDGET) {
              throw new AppError('STORAGE_FULL', '历史数据已达到容量上限，请清理或导出。');
            }
            await requestValue(history.put(record));
            const countChange = stored ? 0 : 1;
            account.estimatedBytes = Math.max(0, account.estimatedBytes + byteChange);
            account.recordCount = Math.max(0, account.recordCount + countChange);
            stats.estimatedBytes = Math.max(0, stats.estimatedBytes + byteChange);
            stats.recordCount = Math.max(0, stats.recordCount + countChange);
            changed = true;
            results.push({ postId, accepted: true });
          }
          if (changed) {
            account.historyRevision += 1;
            await requestValue(transaction.objectStore('accounts').put(account));
            await requestValue(transaction.objectStore('meta').put(stats));
          }
          return results;
        },
      );
    } catch (error) {
      if (!retriedAfterCleanup && error instanceof AppError && error.code === 'STORAGE_FULL') {
        const cleaned = await this.cleanup();
        if (cleaned > 0) return this.ingest(tabId, documentId, browserSessionId, events, true);
      }
      throw error;
    }
  }

  async query(query: HistoryQuery, isCancelled?: () => boolean, pageSize = PAGE_SIZE): Promise<HistoryQueryResult> {
    requireAccount(query.accountKey);
    if (typeof query.keywords !== 'string' || query.keywords.length > 200 ||
        (query.fromInclusive !== undefined && !Number.isFinite(query.fromInclusive)) ||
        (query.toExclusive !== undefined && !Number.isFinite(query.toExclusive)) ||
        (query.before && (!Number.isFinite(query.before.lastSeenAt) || typeof query.before.postId !== 'string'))) {
      throw new AppError('INVALID_REQUEST', '历史查询条件无效。');
    }
    const checkCancelled = (): void => {
      if (isCancelled?.()) throw new AppError('QUERY_CANCELLED', '查询已被新条件替换。');
    };
    checkCancelled();
    const cutoff = Date.now() - RETENTION_MS;
    const keywords = query.keywords.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    const author = query.authorHandle?.replace(/^@/, '').toLowerCase();
    const result = await this.transact(['history', 'accounts'], 'readonly', async (transaction) => {
      checkCancelled();
      const account = await readAccount(transaction, query.accountKey);
      checkCancelled();
      const records: HistoryRecord[] = [];
      let total = 0;
      const lower = Math.max(cutoff, query.fromInclusive ?? 0);
      const upper = query.toExclusive ?? Number.MAX_SAFE_INTEGER;
      if (lower < upper) {
        const prefix = author ? [query.accountKey, author] : [query.accountKey];
        const lowerKey = lower === cutoff ? [...prefix, lower, []] : [...prefix, lower];
        const range = IDBKeyRange.bound(lowerKey, [...prefix, upper], false, true);
        const index = transaction.objectStore('history').index(author ? 'byAuthorSeen' : 'byAccountSeen');
        if (keywords.length) {
          let batchRange = range;
          while (true) {
            checkCancelled();
            const batch = await requestValue<HistoryRecord[]>(index.getAll(batchRange, 500));
            checkCancelled();
            for (const record of batch) {
              const snapshot = record.snapshot;
              const searchable = [
                snapshot.text, snapshot.authorName, snapshot.authorHandle,
                snapshot.quote?.text, snapshot.quote?.authorName, snapshot.quote?.authorHandle,
              ].filter(Boolean).join('\n').normalize('NFKC').toLowerCase();
              if (!keywords.every((keyword) => searchable.includes(keyword))) continue;
              total += 1;
              if (query.before && (
                record.lastSeenAt > query.before.lastSeenAt ||
                (record.lastSeenAt === query.before.lastSeenAt && record.postId >= query.before.postId)
              )) continue;
              records.push(record);
              if (records.length > pageSize + 1) records.shift();
            }
            if (batch.length < 500) break;
            const last = batch[batch.length - 1]!;
            const lastKey = author
              ? [last.accountKey, last.snapshot.authorHandle, last.lastSeenAt, last.postId]
              : [last.accountKey, last.lastSeenAt, last.postId];
            batchRange = IDBKeyRange.bound(lastKey, range.upper, true, range.upperOpen);
          }
          records.reverse();
        } else {
          if (!author && query.fromInclusive === undefined && query.toExclusive === undefined) {
            const expiredRange = IDBKeyRange.bound([query.accountKey], [query.accountKey, cutoff, []]);
            total = account.recordCount - await requestValue(index.count(expiredRange));
          } else {
            total = await requestValue(index.count(range));
          }
          checkCancelled();
          let pageRange: IDBKeyRange | null = range;
          if (query.before) {
            const before = [...prefix, query.before.lastSeenAt, query.before.postId];
            if (indexedDB.cmp(before, range.lower) <= 0) pageRange = null;
            else if (indexedDB.cmp(before, range.upper) < 0) {
              pageRange = IDBKeyRange.bound(range.lower, before, false, true);
            }
          }
          if (pageRange) await scan(index, pageRange, 'prev', (cursor) => {
            checkCancelled();
            records.push(cursor.value as HistoryRecord);
            if (records.length > pageSize) return false;
          });
        }
      }
      checkCancelled();
      const hasMore = records.length > pageSize;
      if (hasMore) records.pop();
      const last = records.at(-1);
      return {
        records,
        nextCursor: hasMore && last ? { lastSeenAt: last.lastSeenAt, postId: last.postId } : null,
        total,
        historyRevision: account.historyRevision,
        deleteEpoch: account.deleteEpoch,
      };
    });
    checkCancelled();
    return result;
  }

  async listAccounts(): Promise<Array<{ accountKey: AccountKey; displayName: string; count: number }>> {
    const cutoff = Date.now() - RETENTION_MS;
    return this.transact(['history', 'accounts'], 'readonly', async (transaction) => {
      const accounts = await requestValue<AccountState[]>(transaction.objectStore('accounts').getAll());
      const index = transaction.objectStore('history').index('byAccountSeen');
      const counted = await Promise.all(accounts.map(async (account) => {
        const expiredRange = IDBKeyRange.bound([account.accountKey], [account.accountKey, cutoff, []]);
        const count = account.recordCount - await requestValue(index.count(expiredRange));
        return { accountKey: account.accountKey, displayName: account.displayName, count };
      }));
      return counted.filter((account) => account.count > 0)
        .sort((left, right) => left.accountKey.localeCompare(right.accountKey));
    });
  }

  async deleteRecords(
    accountKey: AccountKey,
    expectedDeleteEpoch: number,
    postIds: string[] | null,
  ): Promise<{ deleted: number; historyRevision: number; deleteEpoch: number }> {
    requireAccount(accountKey);
    if (!Number.isSafeInteger(expectedDeleteEpoch) || expectedDeleteEpoch < 0 ||
        (postIds !== null && (postIds.length === 0 || postIds.length > 1000))) {
      throw new AppError('INVALID_REQUEST', '删除范围或版本无效。');
    }
    if (postIds) postIds.forEach(requireText);
    return this.transact([...HISTORY_WRITES, 'deleteFences'], 'readwrite', async (transaction) => {
      const account = await readAccount(transaction, accountKey);
      if (account.deleteEpoch !== expectedDeleteEpoch) {
        throw new AppError('STALE_DELETE_STATE', '删除状态已变化，请重新查询后决定是否操作。');
      }
      if (account.deleteEpoch === Number.MAX_SAFE_INTEGER) {
        throw new AppError('STORAGE_WRITE_FAILED', '删除序号已达到安全整数上限。');
      }
      account.deleteEpoch += 1;
      const stats = await readStats(transaction);
      const history = transaction.objectStore('history');
      const fences = transaction.objectStore('deleteFences');
      let deleted = 0;
      let deletedBytes = 0;
      if (postIds === null) {
        account.clearEpoch = account.deleteEpoch;
        await scan(history, accountRange(accountKey), 'next', (cursor) => {
          const record = cursor.value as HistoryRecord;
          deleted += 1;
          deletedBytes += record.estimatedBytes;
          cursor.delete();
        });
        await scan(fences.index('byAccount'), IDBKeyRange.only(accountKey), 'next', (cursor) => {
          cursor.delete();
        });
      } else {
        for (const postId of new Set(postIds)) {
          await requestValue(fences.put({ accountKey, postId, epoch: account.deleteEpoch } satisfies DeleteFence));
          const record = await requestValue<HistoryRecord | undefined>(history.get([accountKey, postId]));
          if (!record) continue;
          deleted += 1;
          deletedBytes += record.estimatedBytes;
          await requestValue(history.delete([accountKey, postId]));
        }
      }
      account.historyRevision += 1;
      account.recordCount -= deleted;
      account.estimatedBytes -= deletedBytes;
      stats.recordCount -= deleted;
      stats.estimatedBytes -= deletedBytes;
      await requestValue(transaction.objectStore('accounts').put(account));
      await requestValue(transaction.objectStore('meta').put(stats));
      return { deleted, historyRevision: account.historyRevision, deleteEpoch: account.deleteEpoch };
    });
  }

  async cleanup(onAccountChanged?: (accountKey: AccountKey) => void): Promise<number> {
    const cutoff = Date.now() - RETENTION_MS;
    let total = 0;
    let batchCount: number;
    const changedAccounts = new Set<AccountKey>();
    do {
      const batch = await this.transact(HISTORY_WRITES, 'readwrite', async (transaction) => {
        const history = transaction.objectStore('history');
        const expired = await requestValue<HistoryRecord[]>(
          history.index('byLastSeen').getAll(IDBKeyRange.upperBound(cutoff), 500),
        );
        if (!expired.length) return { count: 0, keys: [] as AccountKey[] };
        const accounts = new Map<AccountKey, AccountState>();
        const stats = await readStats(transaction);
        for (const record of expired) {
          let account = accounts.get(record.accountKey);
          if (!account) {
            account = await readAccount(transaction, record.accountKey);
            account.historyRevision += 1;
            accounts.set(record.accountKey, account);
          }
          await requestValue(history.delete([record.accountKey, record.postId]));
          account.recordCount = Math.max(0, account.recordCount - 1);
          account.estimatedBytes = Math.max(0, account.estimatedBytes - record.estimatedBytes);
          stats.recordCount = Math.max(0, stats.recordCount - 1);
          stats.estimatedBytes = Math.max(0, stats.estimatedBytes - record.estimatedBytes);
        }
        for (const account of accounts.values()) {
          await requestValue(transaction.objectStore('accounts').put(account));
        }
        await requestValue(transaction.objectStore('meta').put(stats));
        return { count: expired.length, keys: [...accounts.keys()] };
      });
      batchCount = batch.count;
      for (const key of batch.keys) changedAccounts.add(key);
      total += batchCount;
    } while (batchCount === 500);
    await this.transact(['captures', 'deleteFences'], 'readwrite', pruneFences);
    if (onAccountChanged) {
      for (const key of changedAccounts) onAccountChanged(key);
    }
    return total;
  }

  async stats(): Promise<{ estimatedBytes: number; recordCount: number }> {
    const cutoff = Date.now() - RETENTION_MS;
    return this.transact(['meta', 'history'], 'readonly', async (transaction) => {
      const stats = await readStats(transaction);
      let expiredCount = 0;
      let expiredBytes = 0;
      await scan(
        transaction.objectStore('history').index('byLastSeen'),
        IDBKeyRange.upperBound(cutoff),
        'next',
        (cursor) => {
          const record = cursor.value as HistoryRecord;
          expiredCount += 1;
          expiredBytes += record.estimatedBytes;
        },
      );
      return {
        estimatedBytes: Math.max(0, stats.estimatedBytes - expiredBytes),
        recordCount: Math.max(0, stats.recordCount - expiredCount),
      };
    });
  }

  async exportAccount(
    accountKey: AccountKey,
    onChunk: (chunk: string, sequence: number) => void,
  ): Promise<{ count: number; exportedAt: number }> {
    requireAccount(accountKey);
    const exportedAt = Date.now();
    const cutoff = exportedAt - RETENTION_MS;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      return await this.transact(['history'], 'readonly', async (transaction) => {
        timeout = setTimeout(() => {
          timedOut = true;
          transaction.abort();
        }, 60_000);
        let sequence = 0;
        let count = 0;
        let chunk = `${JSON.stringify({ type: 'metadata', version: 1, accountKey, exportedAt })}\n`;
        let chunkBytes = encoder.encode(chunk).byteLength;
        await scan(transaction.objectStore('history'), accountRange(accountKey), 'next', (cursor) => {
          const record = cursor.value as HistoryRecord;
          if (record.lastSeenAt <= cutoff) return;
          const line = `${JSON.stringify({
            postId: record.postId,
            snapshot: record.snapshot,
            firstSeenAt: record.firstSeenAt,
            lastSeenAt: record.lastSeenAt,
            contentObservedAt: record.contentObservedAt,
          })}\n`;
          const lineBytes = encoder.encode(line).byteLength;
          if (lineBytes > MESSAGE_BUDGET) {
            throw new AppError('EXPORT_FAILED', '单条历史无法放入导出分块。');
          }
          if (chunkBytes + lineBytes > MESSAGE_BUDGET) {
            onChunk(chunk, sequence++);
            chunk = '';
            chunkBytes = 0;
          }
          chunk += line;
          chunkBytes += lineBytes;
          count += 1;
        });
        if (chunk) onChunk(chunk, sequence);
        return { count, exportedAt };
      });
    } catch (error) {
      if (timedOut) throw new AppError('EXPORT_TIMEOUT', '历史导出超过 60 秒，请重试。');
      throw storageError(error, 'EXPORT_FAILED');
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}
