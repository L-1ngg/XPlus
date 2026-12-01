import { browser } from 'wxt/browser';
import { AppError } from './errors';
import type {
  AccountKey, CaptureContext, CaptureEvent, CaptureProposal, FeedTimeline,
  HistoryMode, HistoryQuery, HistoryQueryResult, ModuleStatus, Settings, SettingsState,
} from './types';

type FeedIdentity = { contextId: string };
type FeedItems = FeedIdentity & { nativeRootToken: string; items: import('./types').PostSnapshot[]; scrollY: number };

export interface RequestPayloads {
  SETTINGS_GET: Record<string, never>;
  SETTINGS_PATCH: { patch: Partial<Settings>; expectedRevision: number };
  STATUS_GET: { tabId?: number };
  STATUS_UPDATE: { status: ModuleStatus };
  PAGE_CONTEXT_CHANGED: Pick<CaptureProposal, 'pageInstanceId' | 'viewSequence' | 'routeKey'>;
  CONTEXT_OPEN: CaptureProposal;
  CONTEXT_PAUSE: { contextId: string };
  CONTEXT_RESUME: { contextId: string; proposal: CaptureProposal };
  CONTEXT_CLOSE: { contextId: string };
  HISTORY_INGEST: { events: CaptureEvent[]; mode: HistoryMode };
  ACCOUNTS_LIST: Record<string, never>;
  HISTORY_QUERY: { query: HistoryQuery; queryId: string };
  HISTORY_DELETE: { accountKey: AccountKey; expectedDeleteEpoch: number; postIds: string[] | null };
  HISTORY_RECENT: { accountKey: AccountKey; limit: number; before?: HistoryQuery['before'] };
  OPEN_PAGE: { page: 'history' | 'options'; accountKey?: AccountKey };
  FEED_GET: FeedIdentity;
  FEED_ATTACH_LIVE: FeedItems;
  FEED_CAPTURE: FeedItems;
  FEED_MOVE: FeedIdentity & { expectedRevision: number; batchId: string; scrollY: number };
  FEED_PREPARE_REFRESH: FeedIdentity & { operationId: string; baseBatchId: string; expectedRevision: number };
  FEED_CLAIM_REFRESH: FeedIdentity & { operationId: string; nativeRootToken: string };
  FEED_COMMIT_REFRESH: FeedItems & { operationId: string };
  FEED_CANCEL_REFRESH: FeedIdentity & { operationId: string };
  FEED_INVALIDATE: FeedIdentity;
}

export interface ResultPayloads {
  SETTINGS_GET: SettingsState;
  SETTINGS_PATCH: SettingsState;
  STATUS_GET: { pages: Array<ModuleStatus & { tabId: number }>; storage: { estimatedBytes: number; recordCount: number } };
  STATUS_UPDATE: null;
  PAGE_CONTEXT_CHANGED: null;
  CONTEXT_OPEN: CaptureContext;
  CONTEXT_PAUSE: CaptureContext;
  CONTEXT_RESUME: CaptureContext;
  CONTEXT_CLOSE: CaptureContext;
  HISTORY_INGEST: Array<{ postId: string; accepted: boolean; code?: string }>;
  ACCOUNTS_LIST: Array<{ accountKey: AccountKey; displayName: string; count: number }>;
  HISTORY_QUERY: HistoryQueryResult & { queryId: string };
  HISTORY_DELETE: { deleted: number; historyRevision: number; deleteEpoch: number };
  HISTORY_RECENT: HistoryQueryResult;
  OPEN_PAGE: null;
  FEED_GET: FeedTimeline;
  FEED_ATTACH_LIVE: FeedTimeline;
  FEED_CAPTURE: FeedTimeline;
  FEED_MOVE: FeedTimeline;
  FEED_PREPARE_REFRESH: FeedTimeline;
  FEED_CLAIM_REFRESH: FeedTimeline;
  FEED_COMMIT_REFRESH: FeedTimeline;
  FEED_CANCEL_REFRESH: FeedTimeline;
  FEED_INVALIDATE: null;
}

export type RequestType = keyof RequestPayloads;
export type Request = {
  [Key in RequestType]: { version: 1; requestId: string; type: Key; payload: RequestPayloads[Key] }
}[RequestType];
export type Response<Data = unknown> =
  | { ok: true; data: Data }
  | { ok: false; error: { code: string; message: string; retryable: boolean } };

export async function rpc<Key extends RequestType>(type: Key, payload: RequestPayloads[Key], timeoutMs = 15_000): Promise<ResultPayloads[Key]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      browser.runtime.sendMessage({ version: 1, requestId: crypto.randomUUID(), type, payload }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AppError('RESPONSE_UNKNOWN', '未收到后台确认，请重新查询操作结果。', true)), timeoutMs);
      }),
    ]) as Response<ResultPayloads[Key]> | undefined;
    if (!response) throw new AppError('RESPONSE_UNKNOWN', '后台连接中断，操作结果待确认。', true);
    if (!response.ok) throw new AppError(response.error.code, response.error.message, response.error.retryable);
    return response.data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('RESPONSE_UNKNOWN', '后台连接中断，操作结果待确认。', true);
  } finally {
    clearTimeout(timer);
  }
}
