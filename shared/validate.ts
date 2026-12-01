import { AppError } from './errors';
import { jsonBytes, MESSAGE_BUDGET, PAGE_SIZE, SNAPSHOT_BUDGET } from './limits';
import type { Request } from './messages';
import type { AccountKey, CaptureProposal, PostSnapshot } from './types';
import { safeWebUrl, statusId } from './url';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('INVALID_REQUEST', '请求格式无效。');
  return value as Record<string, unknown>;
}

export function string(value: unknown, limit = 300): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > limit) throw new AppError('INVALID_REQUEST', '请求文本无效。');
  return value;
}

export function integer(value: unknown, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new AppError('INVALID_REQUEST', '请求数值无效。');
  return value as number;
}

export function accountKey(value: unknown): AccountKey {
  if (typeof value !== 'string' || !/^handle:[a-z0-9_]{1,15}$/.test(value)) throw new AppError('INVALID_REQUEST', '账号标识无效。');
  return value as AccountKey;
}

export function proposal(value: unknown): CaptureProposal {
  const data = object(value);
  string(data.pageInstanceId, 100);
  integer(data.viewSequence);
  accountKey(data.accountKey);
  const route = string(data.routeKey, 3000);
  if (!/^(home:(?:for-you|following|unknown)|detail:\d+|search:.*|profile:\/.*|unsupported:\/.*)$/.test(route)) throw new AppError('INVALID_REQUEST', '页面标识无效。');
  return data as unknown as CaptureProposal;
}

export function snapshot(value: unknown): PostSnapshot {
  const data = object(value);
  const id = string(data.postId, 30);
  if (!/^\d+$/.test(id) || statusId(string(data.permalink, 4096)) !== id) throw new AppError('INVALID_REQUEST', '推文链接无效。');
  if (!/^[a-z0-9_]{1,15}$/.test(string(data.authorHandle, 15))) throw new AppError('INVALID_REQUEST', '作者无效。');
  if (typeof data.authorName !== 'string' || data.authorName.length > 300 || typeof data.text !== 'string') throw new AppError('INVALID_REQUEST', '快照文本无效。');
  if (!['full', 'partial', 'unknown'].includes(String(data.textState)) || typeof data.truncatedByLimit !== 'boolean') throw new AppError('INVALID_REQUEST', '快照状态无效。');
  if (data.avatarUrl !== null && (!safeWebUrl(data.avatarUrl) || String(data.avatarUrl).length > 4096)) throw new AppError('INVALID_REQUEST', '头像地址无效。');
  if (data.postedAt !== null && (typeof data.postedAt !== 'number' || !Number.isFinite(data.postedAt) || data.postedAt < 0 || data.postedAt > Date.now() + 300_000)) throw new AppError('INVALID_REQUEST', '发布时间无效。');
  if (!Array.isArray(data.media) || data.media.length > 16) throw new AppError('INVALID_REQUEST', '媒体格式无效。');
  for (const item of data.media) {
    const media = object(item);
    if (!['image', 'video', 'unknown'].includes(String(media.kind)) || !safeWebUrl(media.previewUrl) || String(media.previewUrl).length > 4096) throw new AppError('INVALID_REQUEST', '媒体地址无效。');
  }
  if (data.quote !== null) {
    const quote = object(data.quote);
    if (typeof quote.text !== 'string') throw new AppError('INVALID_REQUEST', '引用文本无效。');
    if (quote.postId !== null && !/^\d{1,30}$/.test(string(quote.postId, 30))) throw new AppError('INVALID_REQUEST', '引用 ID 无效。');
    if (quote.permalink !== null && (typeof quote.permalink !== 'string' || statusId(quote.permalink) !== quote.postId)) throw new AppError('INVALID_REQUEST', '引用地址无效。');
    if (quote.authorHandle !== null && !/^[a-z0-9_]{1,15}$/.test(string(quote.authorHandle, 15))) throw new AppError('INVALID_REQUEST', '引用作者无效。');
    if (quote.authorName !== null && (typeof quote.authorName !== 'string' || quote.authorName.length > 300)) throw new AppError('INVALID_REQUEST', '引用作者无效。');
  }
  if (jsonBytes(data) > SNAPSHOT_BUDGET) throw new AppError('INVALID_REQUEST', '单条快照过大。');
  return data as unknown as PostSnapshot;
}

export function validateRequest(value: unknown): Request {
  if (jsonBytes(value) > MESSAGE_BUDGET) throw new AppError('INVALID_REQUEST', '单次请求过大。');
  const request = object(value);
  if (request.version !== 1) throw new AppError('INVALID_REQUEST', '请求版本无效。');
  string(request.requestId, 100);
  const type = string(request.type, 60);
  const data = object(request.payload);
  if (type.startsWith('FEED_')) {
    string(data.contextId, 100);
    if (['FEED_ATTACH_LIVE', 'FEED_CAPTURE', 'FEED_COMMIT_REFRESH'].includes(type)) {
      string(data.nativeRootToken, 100);
      if (!Array.isArray(data.items) || data.items.length > 200) throw new AppError('INVALID_REQUEST', '推荐快照格式无效。');
      data.items.forEach(snapshot);
      if (typeof data.scrollY !== 'number' || !Number.isFinite(data.scrollY) || data.scrollY < 0) throw new AppError('INVALID_REQUEST', '滚动位置无效。');
    }
    if (['FEED_PREPARE_REFRESH', 'FEED_CLAIM_REFRESH', 'FEED_COMMIT_REFRESH', 'FEED_CANCEL_REFRESH'].includes(type)) string(data.operationId, 100);
    if (type === 'FEED_CLAIM_REFRESH') string(data.nativeRootToken, 100);
    if (type === 'FEED_MOVE' || type === 'FEED_PREPARE_REFRESH') integer(data.expectedRevision);
    if (type === 'FEED_MOVE') {
      string(data.batchId, 100);
      if (typeof data.scrollY !== 'number' || !Number.isFinite(data.scrollY) || data.scrollY < 0) throw new AppError('INVALID_REQUEST', '滚动位置无效。');
    }
    if (type === 'FEED_PREPARE_REFRESH') string(data.baseBatchId, 100);
    if (!['FEED_GET', 'FEED_ATTACH_LIVE', 'FEED_CAPTURE', 'FEED_MOVE', 'FEED_PREPARE_REFRESH', 'FEED_CLAIM_REFRESH', 'FEED_COMMIT_REFRESH', 'FEED_CANCEL_REFRESH', 'FEED_INVALIDATE'].includes(type)) throw new AppError('INVALID_REQUEST', '未知推荐请求。');
  } else if (type === 'PAGE_CONTEXT_CHANGED') {
    string(data.pageInstanceId, 100);
    integer(data.viewSequence);
    const route = string(data.routeKey, 3000);
    if (!/^(home:following|detail:\d+|search:.*|profile:\/.*|unsupported:\/)$/.test(route)) throw new AppError('INVALID_REQUEST', '页面状态无效。');
  } else if (type === 'CONTEXT_OPEN') proposal(data);
  else if (type === 'CONTEXT_RESUME') { string(data.contextId, 100); proposal(data.proposal); }
  else if (type === 'CONTEXT_CLOSE' || type === 'CONTEXT_PAUSE') string(data.contextId, 100);
  else if (type === 'HISTORY_INGEST') {
    if (!['detail', 'visible'].includes(String(data.mode)) || !Array.isArray(data.events) || data.events.length > 20) throw new AppError('INVALID_REQUEST', '记录批次无效。');
    for (const item of data.events) {
      const event = object(item);
      if (event.kind !== 'observe' && event.kind !== 'enrich') throw new AppError('INVALID_REQUEST', '记录事件无效。');
      string(event.contextId, 100);
      string(event.episodeId, 160);
      for (const time of [event.observedAt, event.contentObservedAt]) {
        if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > Date.now() + 300_000) throw new AppError('INVALID_REQUEST', '记录时间无效。');
      }
      snapshot(event.snapshot);
    }
  } else if (type === 'HISTORY_QUERY') {
    string(data.queryId, 100);
    const query = object(data.query);
    accountKey(query.accountKey);
    if (typeof query.keywords !== 'string' || query.keywords.length > 200) throw new AppError('INVALID_REQUEST', '搜索内容最多 200 个字符。');
    if (query.authorHandle !== undefined && (typeof query.authorHandle !== 'string' || !/^@?[A-Za-z0-9_]{0,15}$/.test(query.authorHandle))) throw new AppError('INVALID_REQUEST', '作者筛选无效。');
    for (const name of ['fromInclusive', 'toExclusive']) if (query[name] !== undefined) integer(query[name]);
    if (query.before !== undefined) { const before = object(query.before); integer(before.lastSeenAt); string(before.postId, 30); }
  } else if (type === 'HISTORY_RECENT') {
    accountKey(data.accountKey);
    if (integer(data.limit, 1) > PAGE_SIZE) throw new AppError('INVALID_REQUEST', '读取条数无效。');
    if (data.before !== undefined) { const before = object(data.before); integer(before.lastSeenAt); string(before.postId, 30); }
  } else if (type === 'HISTORY_DELETE') {
    accountKey(data.accountKey);
    integer(data.expectedDeleteEpoch);
    if (data.postIds !== null && (!Array.isArray(data.postIds) || data.postIds.length > 1000 || data.postIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)))) throw new AppError('INVALID_REQUEST', '删除范围无效。');
  } else if (type === 'SETTINGS_PATCH') {
    object(data.patch);
    integer(data.expectedRevision);
  } else if (type === 'STATUS_GET') {
    if (data.tabId !== undefined) integer(data.tabId);
  } else if (type === 'STATUS_UPDATE') {
    const status = object(data.status);
    if (status.accountKey !== null) accountKey(status.accountKey);
    for (const name of ['history', 'feed', 'share', 'cleanup']) if (typeof status[name] !== 'string' || String(status[name]).length > 300) throw new AppError('INVALID_REQUEST', '状态格式无效。');
    integer(status.updatedAt);
  } else if (type === 'OPEN_PAGE') {
    if (data.page !== 'history' && data.page !== 'options') throw new AppError('INVALID_REQUEST', '页面无效。');
    if (data.accountKey !== undefined) accountKey(data.accountKey);
  } else if (!['SETTINGS_GET', 'ACCOUNTS_LIST'].includes(type)) throw new AppError('INVALID_REQUEST', '未知请求。');
  return request as unknown as Request;
}
