import { AppError } from '../shared/errors';
import {
  FEED_BATCH_BUDGET,
  FEED_BUDGET,
  SESSION_SOFT_LIMIT,
  jsonBytes,
} from '../shared/limits';
import type { CaptureContext, FeedBatch, FeedTimeline, PostSnapshot } from '../shared/types';

interface FeedControl {
  context: Pick<CaptureContext, 'contextId' | 'documentId' | 'viewSequence' | 'browserSessionId'>;
  refreshTarget: { contextId: string; operationId: string } | null;
  stoppedOperation: { operationId: string; code: string } | null;
  completedResult: FeedTimeline | null;
}

export interface FeedRoot {
  schemaVersion: 1;
  timelines: Record<string, FeedTimeline>;
  controls: Record<string, FeedControl>;
}

export interface FeedStorage {
  get: () => Promise<FeedRoot | null>;
  set: (root: FeedRoot) => Promise<void>;
  getBytesInUse: () => Promise<number>;
}

const SESSION_KEY = 'xplus.feed';
const MAX_BATCHES = 20;
const MAX_ITEMS = 200;
const PREPARE_TIMEOUT = 30_000;
const TARGET_TIMEOUT = 15_000;

function emptyTimeline(): FeedTimeline {
  return {
    revision: 0,
    batches: [],
    cursor: -1,
    liveBinding: null,
    pendingRefresh: null,
    lastCompletedRefresh: null,
  };
}

function defaultStorage(): FeedStorage {
  return {
    async get() {
      const { browser } = await import('wxt/browser');
      const values = await browser.storage.session.get(SESSION_KEY);
      return (values[SESSION_KEY] as FeedRoot | undefined) ?? null;
    },
    async set(root) {
      const { browser } = await import('wxt/browser');
      await browser.storage.session.set({ [SESSION_KEY]: root });
    },
    async getBytesInUse() {
      const { browser } = await import('wxt/browser');
      return browser.storage.session.getBytesInUse(null);
    },
  };
}

function stale(message = '推荐页面已变化，请重新读取批次状态。'): never {
  throw new AppError('STALE_FEED_STATE', message);
}

function isQuotaError(error: unknown): boolean {
  return (error instanceof AppError && error.code === 'STORAGE_FULL')
    || (error instanceof Error && /quota|storage.*exceed|exceed.*storage/i.test(error.message));
}

export class FeedStore {
  private readonly storage: FeedStorage;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(storage?: FeedStorage) {
    this.storage = storage ?? defaultStorage();
  }

  get(context: CaptureContext): Promise<FeedTimeline> {
    return this.run(context, undefined, (_root, _key, timeline) => timeline);
  }

  attachLive(
    context: CaptureContext,
    nativeRootToken: string,
    items: PostSnapshot[],
    scrollY: number,
  ): Promise<FeedTimeline> {
    const snapshots = structuredClone(items);
    return this.run(context, nativeRootToken, (_root, _key, timeline, control, current) => {
      if (timeline.pendingRefresh || control.refreshTarget?.contextId === current.contextId) {
        stale('本页面属于刷新操作，请完成该操作或由用户重新刷新。');
      }
      if (this.matchesLive(timeline, current, nativeRootToken)) {
        if (timeline.cursor === timeline.batches.length - 1) return timeline;
        timeline.cursor = timeline.batches.length - 1;
        timeline.revision += 1;
        return;
      }
      const batch = this.makeBatch(snapshots, scrollY);
      timeline.batches.push(batch);
      timeline.cursor = timeline.batches.length - 1;
      timeline.liveBinding = this.liveBinding(current, nativeRootToken, batch.batchId);
      timeline.revision += 1;
    }, true, false, true);
  }

  capture(
    context: CaptureContext,
    nativeRootToken: string,
    items: PostSnapshot[],
    scrollY: number,
  ): Promise<FeedTimeline> {
    const snapshots = structuredClone(items);
    return this.run(context, nativeRootToken, (_root, _key, timeline, _control, current) => {
      if (timeline.pendingRefresh || timeline.cursor !== timeline.batches.length - 1
        || !this.matchesLive(timeline, current, nativeRootToken)) {
        stale('当前不是可采集的实时推荐批次。');
      }
      const batch = timeline.batches[timeline.cursor];
      if (!batch) stale();
      this.updateBatch(batch, snapshots, scrollY);
      timeline.revision += 1;
    });
  }

  move(
    context: CaptureContext,
    expectedRevision: number,
    batchId: string,
    scrollY: number,
  ): Promise<FeedTimeline> {
    return this.run(context, undefined, (_root, _key, timeline) => {
      if (timeline.pendingRefresh || timeline.revision !== expectedRevision) stale();
      const targetIndex = timeline.batches.findIndex(batch => batch.batchId === batchId);
      if (targetIndex < 0) stale('目标批次已不存在，请重新读取批次状态。');
      const currentBatch = timeline.batches[timeline.cursor];
      if (currentBatch) currentBatch.scrollY = this.scrollPosition(scrollY);
      timeline.cursor = targetIndex;
      timeline.revision += 1;
    });
  }

  prepareRefresh(
    context: CaptureContext,
    operationId: string,
    baseBatchId: string,
    expectedRevision: number,
  ): Promise<FeedTimeline> {
    return this.run(context, undefined, (_root, _key, timeline, control, current) => {
      this.assertToken(operationId);
      const completed = this.completed(timeline, control, operationId);
      if (completed) return completed;
      this.assertNotStopped(control, operationId);
      const pending = timeline.pendingRefresh;
      if (pending) {
        if (pending.operationId === operationId && pending.baseBatchId === baseBatchId
          && pending.sourceDocumentId === current.documentId
          && pending.sourceContextId === current.contextId) return timeline;
        stale('已有尚未完成的刷新操作。');
      }
      if (timeline.revision !== expectedRevision
        || timeline.batches[timeline.cursor]?.batchId !== baseBatchId) stale();
      const now = Date.now();
      timeline.pendingRefresh = {
        operationId,
        baseBatchId,
        sourceDocumentId: current.documentId,
        sourceContextId: current.contextId,
        targetDocumentId: null,
        targetContextId: null,
        targetViewSequence: null,
        targetNativeRootToken: null,
        startedAt: now,
        expiresAt: now + PREPARE_TIMEOUT,
      };
      timeline.revision += 1;
    }, false);
  }

  claimRefresh(
    context: CaptureContext,
    operationId: string,
    nativeRootToken: string,
  ): Promise<FeedTimeline> {
    return this.run(context, nativeRootToken, (_root, _key, timeline, control, current) => {
      const completed = this.completed(timeline, control, operationId);
      if (completed) return completed;
      const pending = this.pending(timeline, control, operationId);
      if (pending.sourceDocumentId !== current.documentId
        || pending.sourceContextId !== current.contextId) {
        stale('刷新目标必须属于发起操作的当前文档和访问。');
      }
      if (pending.targetDocumentId !== null) {
        if (!this.matchesTarget(timeline, current, nativeRootToken)) stale();
        return timeline;
      }
      pending.targetDocumentId = current.documentId;
      pending.targetContextId = current.contextId;
      pending.targetViewSequence = current.viewSequence;
      pending.targetNativeRootToken = nativeRootToken;
      pending.expiresAt = Math.min(pending.expiresAt, Date.now() + TARGET_TIMEOUT);
      control.refreshTarget = { contextId: current.contextId, operationId };
      timeline.liveBinding = null;
      timeline.revision += 1;
    }, false);
  }

  commitRefresh(
    context: CaptureContext,
    operationId: string,
    nativeRootToken: string,
    items: PostSnapshot[],
    scrollY: number,
  ): Promise<FeedTimeline> {
    const snapshots = structuredClone(items);
    return this.run(context, nativeRootToken, (_root, _key, timeline, control, current) => {
      const completed = this.completed(timeline, control, operationId);
      if (completed) return completed;
      const pending = this.pending(timeline, control, operationId);
      if (!this.matchesTarget(timeline, current, nativeRootToken)) stale();
      const baseIndex = timeline.batches.findIndex(batch => batch.batchId === pending.baseBatchId);
      if (baseIndex < 0) stale('刷新起点已不存在。');
      const batch = this.makeBatch(snapshots, scrollY);
      timeline.batches = [...timeline.batches.slice(0, baseIndex + 1), batch];
      timeline.cursor = timeline.batches.length - 1;
      timeline.liveBinding = this.liveBinding(current, nativeRootToken, batch.batchId);
      timeline.pendingRefresh = null;
      timeline.lastCompletedRefresh = { operationId, batchId: batch.batchId };
      timeline.revision += 1;
      control.refreshTarget = null;
      control.completedResult = structuredClone(timeline);
    }, true, true);
  }

  cancelRefresh(context: CaptureContext, operationId: string): Promise<FeedTimeline> {
    return this.run(context, undefined, (_root, _key, timeline, control, current) => {
      const completed = this.completed(timeline, control, operationId);
      if (completed) return completed;
      if (!timeline.pendingRefresh && control.stoppedOperation?.operationId === operationId) {
        return timeline;
      }
      const pending = this.pending(timeline, control, operationId);
      if (pending.targetContextId !== null
        ? !this.matchesTarget(timeline, current)
        : pending.sourceDocumentId !== current.documentId
          || pending.sourceContextId !== current.contextId) stale();
      this.stopRefresh(timeline, control, 'STALE_FEED_STATE');
    }, false);
  }

  invalidate(context: CaptureContext): Promise<void> {
    const current = structuredClone(context);
    return this.enqueue(async () => {
      const root = await this.load();
      const candidate = structuredClone(root);
      const key = this.key(current);
      const timeline = candidate.timelines[key];
      const control = candidate.controls[key];
      if (!timeline || !control) return;
      if (control.context.contextId === current.contextId
        && this.matchesLive(timeline, current)) {
        timeline.liveBinding = null;
        timeline.revision += 1;
      }
      if (control.context.contextId === current.contextId && control.completedResult) {
        control.completedResult = null;
        timeline.revision += 1;
      }
      if (this.matchesTarget(timeline, current)) {
        this.stopRefresh(timeline, control, 'STALE_FEED_STATE');
      } else if (current.status !== 'active' && timeline.pendingRefresh
        && timeline.pendingRefresh.sourceDocumentId === current.documentId
        && timeline.pendingRefresh.sourceContextId === current.contextId) {
        this.stopRefresh(timeline, control, 'ADAPTER_UNAVAILABLE');
      }
      await this.save(root, candidate, false, undefined, true);
    });
  }

  cancelTabRefresh(tabId: number): Promise<void> {
    return this.enqueue(async () => {
      const root = await this.load();
      const candidate = structuredClone(root);
      for (const [key, timeline] of Object.entries(candidate.timelines)) {
        if (!key.startsWith(`${tabId}:`)) continue;
        const control = candidate.controls[key];
        if (!control) throw new AppError('STORAGE_READ_FAILED', '推荐快照身份信息缺失。');
        this.stopRefresh(timeline, control, 'ADAPTER_UNAVAILABLE');
        if (timeline.liveBinding) {
          timeline.liveBinding = null;
          timeline.revision += 1;
        }
      }
      await this.save(root, candidate, false, undefined, true);
    });
  }

  closeTab(tabId: number): Promise<void> {
    return this.enqueue(async () => {
      const root = await this.load();
      const candidate = structuredClone(root);
      for (const key of Object.keys(candidate.timelines)) {
        if (!key.startsWith(`${tabId}:`)) continue;
        delete candidate.timelines[key];
        delete candidate.controls[key];
      }
      await this.save(root, candidate, false, undefined, true);
    });
  }

  initialize(openTabIds: number[]): Promise<void> {
    const tabs = new Set(openTabIds);
    return this.enqueue(async () => {
      const root = await this.load();
      const candidate = structuredClone(root);
      for (const key of Object.keys(candidate.timelines)) {
        const separator = key.indexOf(':');
        if (tabs.has(Number(key.slice(0, separator)))) continue;
        delete candidate.timelines[key];
        delete candidate.controls[key];
      }
      await this.save(root, candidate, false, undefined, true);
    });
  }

  expirePending(): Promise<number[]> {
    return this.enqueue(async () => {
      let root: FeedRoot;
      try {
        root = structuredClone(await this.storage.get()
          ?? { schemaVersion: 1, timelines: {}, controls: {} });
      } catch {
        throw new AppError('STORAGE_READ_FAILED', '读取推荐快照失败，请重试。', true);
      }
      if (root.schemaVersion !== 1 || !root.timelines || !root.controls) {
        throw new AppError('STORAGE_READ_FAILED', '推荐快照格式不受支持。');
      }
      const candidate = structuredClone(root);
      const now = Date.now();
      const expiredTabs = new Set<number>();
      for (const [key, timeline] of Object.entries(candidate.timelines)) {
        if (!timeline.pendingRefresh || timeline.pendingRefresh.expiresAt > now) continue;
        const control = candidate.controls[key];
        if (!control) throw new AppError('STORAGE_READ_FAILED', '推荐快照身份信息缺失。');
        this.stopRefresh(timeline, control, 'REFRESH_TIMEOUT');
        const separator = key.indexOf(':');
        const tabId = Number(key.slice(0, separator));
        if (Number.isSafeInteger(tabId)) expiredTabs.add(tabId);
      }
      if (expiredTabs.size > 0) {
        await this.save(root, candidate, false, undefined, true);
      }
      return [...expiredTabs];
    });
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private run(
    context: CaptureContext,
    nativeRootToken: string | undefined,
    operation: (
      root: FeedRoot,
      key: string,
      timeline: FeedTimeline,
      control: FeedControl,
      current: CaptureContext,
    ) => FeedTimeline | void,
    allowEviction = true,
    completeRefresh = false,
    reconcileNativeRoot = false,
  ): Promise<FeedTimeline> {
    const current = structuredClone(context);
    return this.enqueue(async () => {
      const loaded = await this.load();
      if (current.status !== 'active' || current.routeKey !== 'home:for-you') {
        throw new AppError('STALE_CONTEXT', '当前访问不是有效的“为你推荐”页面。');
      }
      if (nativeRootToken !== undefined) this.assertToken(nativeRootToken);
      let root = structuredClone(loaded);
      this.reconcile(root, current, reconcileNativeRoot ? nativeRootToken : undefined);
      await this.save(loaded, root, false);
      if (Object.values(root.timelines).some(timeline =>
        timeline.pendingRefresh && timeline.pendingRefresh.expiresAt <= Date.now())) {
        root = await this.load();
      }
      const candidate = structuredClone(root);
      const key = this.key(current);
      const timeline = candidate.timelines[key];
      const control = candidate.controls[key];
      if (!timeline || !control) stale();
      const replay = operation(candidate, key, timeline, control, current);
      if (replay) return structuredClone(replay);
      const deadline = timeline.pendingRefresh?.expiresAt
        ?? (completeRefresh ? root.timelines[key]?.pendingRefresh?.expiresAt : undefined);
      try {
        await this.save(root, candidate, allowEviction, completeRefresh ? key : undefined, false, deadline);
      } catch (error) {
        if (error instanceof AppError && error.code === 'REFRESH_TIMEOUT') await this.load();
        throw error;
      }
      return structuredClone(timeline);
    });
  }

  private async load(): Promise<FeedRoot> {
    let root: FeedRoot;
    try {
      root = structuredClone(await this.storage.get()
        ?? { schemaVersion: 1, timelines: {}, controls: {} });
    } catch {
      throw new AppError('STORAGE_READ_FAILED', '读取推荐快照失败，请重试。', true);
    }
    if (root.schemaVersion !== 1 || !root.timelines || !root.controls) {
      throw new AppError('STORAGE_READ_FAILED', '推荐快照格式不受支持。');
    }
    const candidate = structuredClone(root);
    const now = Date.now();
    for (const [key, timeline] of Object.entries(candidate.timelines)) {
      if (!timeline.pendingRefresh || timeline.pendingRefresh.expiresAt > now) continue;
      const control = candidate.controls[key];
      if (!control) throw new AppError('STORAGE_READ_FAILED', '推荐快照身份信息缺失。');
      this.stopRefresh(timeline, control, 'REFRESH_TIMEOUT');
    }
    await this.save(root, candidate, false, undefined, true);
    return candidate;
  }

  private reconcile(root: FeedRoot, context: CaptureContext, nativeRootToken?: string): void {
    const key = this.key(context);
    for (const [existingKey, timeline] of Object.entries(root.timelines)) {
      if (!existingKey.startsWith(`${context.tabId}:`)) continue;
      const control = root.controls[existingKey];
      if (!control) throw new AppError('STORAGE_READ_FAILED', '推荐快照身份信息缺失。');
      const sameContext = existingKey === key && control.context.contextId === context.contextId
        && control.context.browserSessionId === context.browserSessionId;
      if (timeline.liveBinding && (!sameContext
        || !this.matchesLive(timeline, context, nativeRootToken))) {
        timeline.liveBinding = null;
        timeline.revision += 1;
      }
      if (control.completedResult && (!sameContext
        || (nativeRootToken !== undefined
          && control.completedResult.liveBinding?.nativeRootToken !== nativeRootToken))) {
        control.completedResult = null;
        timeline.revision += 1;
      }
      const pending = timeline.pendingRefresh;
      if (pending && (existingKey !== key
        || control.context.browserSessionId !== context.browserSessionId
        || (pending.targetDocumentId === null
          && (pending.sourceDocumentId !== context.documentId
            || pending.sourceContextId !== context.contextId))
        || (pending.targetDocumentId !== null
          && !this.matchesTarget(timeline, context, nativeRootToken)))) {
        this.stopRefresh(timeline, control, 'STALE_FEED_STATE');
      }
    }
    root.timelines[key] ??= emptyTimeline();
    const control = root.controls[key] ??= {
      context: this.identity(context),
      refreshTarget: null,
      stoppedOperation: null,
      completedResult: null,
    };
    control.context = this.identity(context);
  }

  private async save(
    original: FeedRoot,
    candidate: FeedRoot,
    allowEviction: boolean,
    completedKey?: string,
    cleanupOnly = false,
    deadline?: number,
  ): Promise<void> {
    if (JSON.stringify(original) === JSON.stringify(candidate)) return;
    const updateReceipt = () => {
      if (!completedKey) return;
      const timeline = candidate.timelines[completedKey];
      const control = candidate.controls[completedKey];
      if (timeline && control) control.completedResult = structuredClone(timeline);
    };
    updateReceipt();
    if (!cleanupOnly) {
      for (const [key, timeline] of Object.entries(candidate.timelines)) {
        while (timeline.batches.length > MAX_BATCHES) {
          if (!allowEviction || !this.evictOldest(candidate, key)) {
            throw new AppError('STORAGE_FULL', '当前受保护的推荐批次已达到上限。');
          }
          updateReceipt();
        }
      }
      while (jsonBytes(candidate) > FEED_BUDGET) {
        if (!allowEviction || !this.evictOldest(candidate)) {
          throw new AppError('STORAGE_FULL', '推荐快照容量不足，原有批次已保留。');
        }
        updateReceipt();
      }
      let actualBytes: number;
      try {
        actualBytes = await this.storage.getBytesInUse();
      } catch {
        throw new AppError('STORAGE_READ_FAILED', '读取会话存储占用失败，请重试。', true);
      }
      const originalBytes = jsonBytes(original);
      while (actualBytes + jsonBytes(candidate) - originalBytes >= SESSION_SOFT_LIMIT) {
        if (!allowEviction || !this.evictOldest(candidate)) {
          throw new AppError('STORAGE_FULL', '会话存储容量不足，原有批次已保留。');
        }
        updateReceipt();
      }
    }
    let value = structuredClone(candidate);
    if (deadline !== undefined && deadline <= Date.now()) {
      throw new AppError('REFRESH_TIMEOUT', '刷新操作已超时，请重新刷新。');
    }
    try {
      await this.storage.set(value);
    } catch (error) {
      if (isQuotaError(error) && allowEviction && this.evictOldest(candidate)) {
        updateReceipt();
        value = structuredClone(candidate);
        if (deadline !== undefined && deadline <= Date.now()) {
          throw new AppError('REFRESH_TIMEOUT', '刷新操作已超时，请重新刷新。');
        }
        try {
          await this.storage.set(value);
          return;
        } catch (retryError) {
          error = retryError;
        }
      }
      throw new AppError(
        isQuotaError(error) ? 'STORAGE_FULL' : 'STORAGE_WRITE_FAILED',
        '推荐快照保存失败，原有批次已保留。',
        !isQuotaError(error),
      );
    }
  }

  private evictOldest(root: FeedRoot, onlyKey?: string): boolean {
    let oldest: { key: string; batchId: string; createdAt: number } | undefined;
    for (const [key, timeline] of Object.entries(root.timelines)) {
      if ((onlyKey !== undefined && key !== onlyKey) || timeline.pendingRefresh) continue;
      const selectedId = timeline.batches[timeline.cursor]?.batchId;
      for (const batch of timeline.batches) {
        if (batch.batchId === selectedId || batch.batchId === timeline.liveBinding?.batchId) continue;
        if (!oldest || batch.createdAt < oldest.createdAt) {
          oldest = { key, batchId: batch.batchId, createdAt: batch.createdAt };
        }
      }
    }
    if (!oldest) return false;
    const timeline = root.timelines[oldest.key];
    if (!timeline) return false;
    const selectedId = timeline.batches[timeline.cursor]?.batchId;
    timeline.batches = timeline.batches.filter(batch => batch.batchId !== oldest.batchId);
    timeline.cursor = timeline.batches.findIndex(batch => batch.batchId === selectedId);
    timeline.revision += 1;
    return true;
  }

  private updateBatch(batch: FeedBatch, items: PostSnapshot[], scrollY: number): void {
    const snapshots = new Map(batch.items.map(item => [item.postId, item]));
    for (const item of items) {
      this.assertToken(item.postId);
      const previous = snapshots.get(item.postId);
      snapshots.set(item.postId, previous?.textState === 'full' && item.textState !== 'full'
        ? { ...item, text: previous.text, textState: previous.textState }
        : item);
    }
    batch.items = [...snapshots.values()];
    batch.scrollY = this.scrollPosition(scrollY);
    if (batch.items.length > MAX_ITEMS) {
      batch.items = batch.items.slice(-MAX_ITEMS);
      batch.truncated = true;
    }
    while (batch.items.length && jsonBytes(batch) > FEED_BATCH_BUDGET) {
      batch.items.shift();
      batch.truncated = true;
    }
    if (!batch.items.length) {
      throw new AppError('STORAGE_FULL', '没有可保存的有效推文，或单条推文超过快照容量。');
    }
  }

  private makeBatch(items: PostSnapshot[], scrollY: number): FeedBatch {
    if (!items.length) stale('新批次必须包含至少一条有效原生推文。');
    const batch: FeedBatch = {
      batchId: crypto.randomUUID(),
      createdAt: Date.now(),
      items: [],
      scrollY: 0,
      truncated: false,
    };
    this.updateBatch(batch, items, scrollY);
    return batch;
  }

  private stopRefresh(timeline: FeedTimeline, control: FeedControl, code: string): void {
    const pending = timeline.pendingRefresh;
    if (!pending) return;
    if (pending.targetContextId !== null) {
      control.refreshTarget = { contextId: pending.targetContextId, operationId: pending.operationId };
    }
    control.stoppedOperation = { operationId: pending.operationId, code };
    timeline.pendingRefresh = null;
    timeline.revision += 1;
  }

  private completed(
    timeline: FeedTimeline,
    control: FeedControl,
    operationId: string,
  ): FeedTimeline | null {
    if (timeline.lastCompletedRefresh?.operationId !== operationId) return null;
    if (!control.completedResult) stale('已完成操作的确认结果不可用。');
    return control.completedResult;
  }

  private pending(timeline: FeedTimeline, control: FeedControl, operationId: string) {
    this.assertToken(operationId);
    this.assertNotStopped(control, operationId);
    if (timeline.pendingRefresh?.operationId !== operationId) stale('刷新操作已失效。');
    if (timeline.pendingRefresh.expiresAt <= Date.now()) {
      throw new AppError('REFRESH_TIMEOUT', '刷新操作已超时，请重新刷新。');
    }
    return timeline.pendingRefresh;
  }

  private assertNotStopped(control: FeedControl, operationId: string): void {
    if (control.stoppedOperation?.operationId === operationId) {
      throw new AppError(control.stoppedOperation.code, '刷新操作已结束，请使用新的操作标识重试。');
    }
  }

  private matchesLive(timeline: FeedTimeline, context: CaptureContext, nativeRootToken?: string): boolean {
    const binding = timeline.liveBinding;
    return binding !== null && binding.documentId === context.documentId
      && binding.viewSequence === context.viewSequence
      && binding.batchId === timeline.batches.at(-1)?.batchId
      && (nativeRootToken === undefined || binding.nativeRootToken === nativeRootToken);
  }

  private matchesTarget(timeline: FeedTimeline, context: CaptureContext, nativeRootToken?: string): boolean {
    const pending = timeline.pendingRefresh;
    return pending !== null && pending.targetContextId === context.contextId
      && pending.targetDocumentId === context.documentId
      && pending.targetViewSequence === context.viewSequence
      && (nativeRootToken === undefined || pending.targetNativeRootToken === nativeRootToken);
  }

  private liveBinding(context: CaptureContext, nativeRootToken: string, batchId: string) {
    return {
      batchId,
      documentId: context.documentId,
      viewSequence: context.viewSequence,
      nativeRootToken,
    };
  }

  private identity(context: CaptureContext): FeedControl['context'] {
    return {
      contextId: context.contextId,
      documentId: context.documentId,
      viewSequence: context.viewSequence,
      browserSessionId: context.browserSessionId,
    };
  }

  private key(context: CaptureContext): string {
    return `${context.tabId}:${context.accountKey}`;
  }

  private scrollPosition(scrollY: number): number {
    if (!Number.isFinite(scrollY)) throw new AppError('INVALID_REQUEST', '滚动位置无效。');
    return Math.max(0, scrollY);
  }

  private assertToken(value: string): void {
    if (typeof value !== 'string' || !value.trim()) {
      throw new AppError('INVALID_REQUEST', '推荐批次或页面标识无效。');
    }
  }
}
