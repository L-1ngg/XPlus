import { defineBackground } from 'wxt/utils/define-background';
import { browser, type Browser } from 'wxt/browser';
import { HistoryStore } from '../modules/history-store';
import { FeedStore } from '../modules/feed-store';
import { getSettings, patchSettings } from '../shared/settings';
import { AppError, errorMessage } from '../shared/errors';
import { validateRequest, object, accountKey } from '../shared/validate';
import type { Request, Response } from '../shared/messages';
import type { AccountKey, CaptureProposal, ModuleStatus } from '../shared/types';

export default defineBackground(() => {
  const history = new HistoryStore();
  const feed = new FeedStore();
  const tabQueues = new Map<number, Promise<unknown>>();
  const historyQueries = new Map<string, string>();
  let sessionId = '';
  let initialization: Promise<void> | null = null;
  const initialize = () => initialization ??= (async () => {
    const session = await browser.storage.session.get('browserSessionId');
    sessionId = typeof session.browserSessionId === 'string' ? session.browserSessionId : crypto.randomUUID();
    await browser.storage.session.set({ browserSessionId: sessionId });
    const tabs = await browser.tabs.query({});
    const ids = tabs.flatMap((tab) => typeof tab.id === 'number' ? [tab.id] : []);
    await history.initialize(sessionId, ids);
    await feed.initialize(ids);
    await browser.alarms.create('xplus-cleanup', { periodInMinutes: 60 });
  })();

  const serializeTab = <Data>(tabId: number, operation: () => Promise<Data>): Promise<Data> => {
    const next = (tabQueues.get(tabId) ?? Promise.resolve()).catch(() => undefined).then(operation);
    tabQueues.set(tabId, next);
    void next.finally(() => { if (tabQueues.get(tabId) === next) tabQueues.delete(tabId); }).catch(() => undefined);
    return next;
  };

  const roleOf = (sender: Browser.runtime.MessageSender): 'content' | 'history' | 'popup' | 'options' => {
    if (sender.id !== browser.runtime.id || !sender.url) throw new AppError('FORBIDDEN', '消息来源无效。');
    const url = new URL(sender.url);
    const extension = new URL(browser.runtime.getURL('/'));
    if (url.protocol === extension.protocol && url.hostname === extension.hostname) {
      const path = url.pathname;
      if (path === '/history.html') return 'history';
      if (path === '/popup.html') return 'popup';
      if (path === '/options.html') return 'options';
    }
    if (url.protocol === 'https:' && ['x.com', 'twitter.com'].includes(url.hostname) && !url.port
      && sender.frameId === 0 && typeof sender.tab?.id === 'number' && typeof sender.documentId === 'string') return 'content';
    throw new AppError('FORBIDDEN', '当前页面没有执行此操作的权限。');
  };

  const verify = async (sender: Browser.runtime.MessageSender, proposed: Omit<CaptureProposal, 'accountKey'> & { accountKey?: AccountKey }) => {
    const challenge = crypto.randomUUID();
    const response: unknown = await browser.tabs.sendMessage(sender.tab!.id!, {
      type: 'VERIFY_PAGE_CONTEXT', challenge,
    }, { frameId: 0 });
    const data = object(response);
    if (data.challenge !== challenge || data.pageInstanceId !== proposed.pageInstanceId
      || data.viewSequence !== proposed.viewSequence || proposed.accountKey !== undefined && data.accountKey !== proposed.accountKey || data.routeKey !== proposed.routeKey) {
      throw new AppError('STALE_CONTEXT', '页面已改变，请刷新后再试。');
    }
  };

  const currentCapture = async (sender: Browser.runtime.MessageSender, contextId: string) => {
    const context = await history.getCapture(sender.tab!.id!);
    if (!context || context.contextId !== contextId || context.status !== 'active'
      || context.documentId !== sender.documentId || context.browserSessionId !== sessionId) {
      throw new AppError('STALE_CONTEXT', '当前访问已失效。');
    }
    return context;
  };

  const broadcastHistory = async (key: AccountKey, reason: 'ingest' | 'delete' | 'cleanup') => {
    const state = await history.getAccountState(key);
    if (!state) return;
    await browser.runtime.sendMessage({ type: 'HISTORY_CHANGED', accountKey: key, historyRevision: state.historyRevision, reason }).catch(() => undefined);
  };

  const broadcastFeed = async (exceptTabId?: number) => {
    const tabs = await browser.tabs.query({});
    await Promise.allSettled(tabs.filter((tab) => tab.id !== undefined && tab.id !== exceptTabId).map((tab) =>
      browser.tabs.sendMessage(tab.id!, { type: 'FEED_STATE_CHANGED' }, { frameId: 0 })));
  };

  const clearTabFeedAlarms = async (tabId: number) => {
    const alarms = await browser.alarms.getAll();
    await Promise.all(alarms
      .filter((alarm) => alarm.name.startsWith(`xplus-feed:${tabId}:`))
      .map((alarm) => browser.alarms.clear(alarm.name)));
  };

  const dispatch = async (request: Request, sender: Browser.runtime.MessageSender): Promise<unknown> => {
    await initialize();
    const role = roleOf(sender);
    const contentOnly = request.type.startsWith('CONTEXT_') || request.type.startsWith('FEED_') || request.type === 'HISTORY_INGEST' || request.type === 'HISTORY_RECENT' || request.type === 'STATUS_UPDATE' || request.type === 'PAGE_CONTEXT_CHANGED';
    if (contentOnly && role !== 'content') throw new AppError('FORBIDDEN', '此操作仅允许 X 页面调用。');
    if ((request.type === 'HISTORY_QUERY' || request.type === 'HISTORY_DELETE' || request.type === 'ACCOUNTS_LIST') && role !== 'history') throw new AppError('FORBIDDEN', '请在浏览历史页面管理记录。');
    if (request.type === 'SETTINGS_PATCH' && role !== 'popup' && role !== 'options') throw new AppError('FORBIDDEN', '请在设置中修改开关。');
    if (request.type === 'STATUS_GET' && role === 'content') throw new AppError('FORBIDDEN', '状态仅供扩展页面读取。');
    switch (request.type) {
      case 'SETTINGS_GET': return getSettings();
      case 'SETTINGS_PATCH': {
        const settings = await patchSettings(request.payload.patch, request.payload.expectedRevision);
        await browser.runtime.sendMessage({ type: 'SETTINGS_CHANGED', settings }).catch(() => undefined);
        const tabs = await browser.tabs.query({});
        await Promise.allSettled(tabs.map((tab) => tab.id === undefined ? Promise.resolve() : browser.tabs.sendMessage(tab.id, { type: 'SETTINGS_CHANGED', settings }, { frameId: 0 })));
        return settings;
      }
      case 'STATUS_UPDATE': {
        await browser.storage.session.set({ [`status:${sender.tab!.id!}`]: request.payload.status });
        return null;
      }
      case 'PAGE_CONTEXT_CHANGED': {
        await verify(sender, request.payload);
        const previous = await history.getCapture(sender.tab!.id!);
        if (previous && previous.documentId !== sender.documentId) await history.setCaptureStatus(previous.tabId, previous.contextId, 'closed');
        await feed.cancelTabRefresh(sender.tab!.id!);
        await clearTabFeedAlarms(sender.tab!.id!);
        return null;
      }
      case 'STATUS_GET': {
        // 只按标签页读取状态键：session 里还存着数 MiB 的推荐快照，整体读出代价很高
        const tabIds = request.payload.tabId !== undefined ? [request.payload.tabId]
          : (await browser.tabs.query({})).flatMap((tab) => typeof tab.id === 'number' ? [tab.id] : []);
        const stored = await browser.storage.session.get(tabIds.map((id) => `status:${id}`));
        const pages = Object.entries(stored)
          .map(([key, value]) => ({ ...(value as ModuleStatus), tabId: Number(key.slice(7)) }));
        return { pages, storage: await history.stats() };
      }
      case 'OPEN_PAGE': {
        const page = request.payload.page;
        const url = browser.runtime.getURL(page === 'history' ? '/history.html' : '/options.html');
        await browser.tabs.create({ url: request.payload.accountKey ? `${url}?account=${encodeURIComponent(request.payload.accountKey)}` : url });
        return null;
      }
      case 'CONTEXT_OPEN': {
        await verify(sender, request.payload);
        const previous = await history.getCapture(sender.tab!.id!);
        const context = await history.openCapture({
          ...request.payload, tabId: sender.tab!.id!, documentId: sender.documentId!, browserSessionId: sessionId,
        });
        if (previous && previous.accountKey !== context.accountKey) {
          await feed.cancelTabRefresh(context.tabId);
          await clearTabFeedAlarms(context.tabId);
        }
        if (previous && previous.contextId !== context.contextId) await feed.invalidate(previous);
        return context;
      }
      case 'CONTEXT_PAUSE':
      case 'CONTEXT_CLOSE': {
        const current = await history.getCapture(sender.tab!.id!);
        if (!current || current.documentId !== sender.documentId) throw new AppError('STALE_CONTEXT', '页面访问已失效。');
        const context = await history.setCaptureStatus(sender.tab!.id!, request.payload.contextId, request.type === 'CONTEXT_PAUSE' ? 'paused' : 'closed');
        await feed.invalidate(context);
        await browser.alarms.clear(`xplus-feed:${context.tabId}:${context.accountKey}`);
        return context;
      }
      case 'CONTEXT_RESUME': {
        await verify(sender, request.payload.proposal);
        const current = await history.getCapture(sender.tab!.id!);
        if (!current || current.documentId !== sender.documentId || current.pageInstanceId !== request.payload.proposal.pageInstanceId
          || current.viewSequence !== request.payload.proposal.viewSequence || current.routeKey !== request.payload.proposal.routeKey || current.accountKey !== request.payload.proposal.accountKey) throw new AppError('STALE_CONTEXT', '不能恢复旧访问。');
        return history.setCaptureStatus(sender.tab!.id!, request.payload.contextId, 'active');
      }
      case 'HISTORY_INGEST': {
        const settings = await getSettings();
        if (!settings.values.enabled || !settings.values.historyEnabled || settings.values.historyMode !== request.payload.mode) throw new AppError('POLICY_CHANGED', '记录策略已改变，旧事件已丢弃。');
        if (request.payload.events.length === 0) return [];
        const context = await currentCapture(sender, request.payload.events[0]!.contextId);
        if (context.routeKey.startsWith('unsupported:')) throw new AppError('ADAPTER_UNAVAILABLE', '此页面不记录浏览历史。');
        if (request.payload.mode === 'detail' && request.payload.events.some((event) => context.routeKey !== `detail:${event.snapshot.postId}`)) throw new AppError('POLICY_CHANGED', '详情记录仅保存当前主推文。');
        const result = await history.ingest(sender.tab!.id!, sender.documentId!, sessionId, request.payload.events);
        if (result.some((item) => item.accepted)) await broadcastHistory(context.accountKey, 'ingest');
        return result;
      }
      case 'ACCOUNTS_LIST': return history.listAccounts();
      case 'HISTORY_QUERY': {
        const key = `${sender.tab?.id}:${sender.documentId}`;
        return {
          ...await history.query(request.payload.query, () => historyQueries.get(key) !== request.requestId),
          queryId: request.payload.queryId,
        };
      }
      case 'HISTORY_RECENT': {
        // X 页面只能读它当前登录账号的历史：向该标签页的顶层内容脚本回问一次账号
        const challenge = crypto.randomUUID();
        const page = object(await browser.tabs.sendMessage(sender.tab!.id!, { type: 'VERIFY_PAGE_CONTEXT', challenge }, { frameId: 0 }));
        if (page.challenge !== challenge || page.accountKey !== request.payload.accountKey) throw new AppError('STALE_CONTEXT', '当前账号已变化，请稍后重试。');
        return history.query({
          accountKey: request.payload.accountKey, keywords: '', ...(request.payload.before ? { before: request.payload.before } : {}),
        }, undefined, request.payload.limit);
      }
      case 'HISTORY_DELETE': {
        const result = await history.deleteRecords(request.payload.accountKey, request.payload.expectedDeleteEpoch, request.payload.postIds);
        await broadcastHistory(request.payload.accountKey, 'delete');
        return result;
      }
      default: {
        const context = await currentCapture(sender, request.payload.contextId);
        const feedAlarm = `xplus-feed:${context.tabId}:${context.accountKey}`;
        if (request.type === 'FEED_INVALIDATE') {
          await feed.invalidate(context);
          await browser.alarms.clear(feedAlarm);
          return null;
        }
        const settings = await getSettings();
        if (!settings.values.enabled || !settings.values.feedEnabled || context.routeKey !== 'home:for-you') throw new AppError('ADAPTER_UNAVAILABLE', '推荐回溯仅用于“为你推荐”。');
        let state;
        switch (request.type) {
          case 'FEED_GET': return feed.get(context);
          case 'FEED_ATTACH_LIVE': state = await feed.attachLive(context, request.payload.nativeRootToken, request.payload.items, request.payload.scrollY); break;
          case 'FEED_CAPTURE': state = await feed.capture(context, request.payload.nativeRootToken, request.payload.items, request.payload.scrollY); break;
          case 'FEED_MOVE': state = await feed.move(context, request.payload.expectedRevision, request.payload.batchId, request.payload.scrollY); break;
          case 'FEED_PREPARE_REFRESH': state = await feed.prepareRefresh(context, request.payload.operationId, request.payload.baseBatchId, request.payload.expectedRevision); break;
          case 'FEED_CLAIM_REFRESH': state = await feed.claimRefresh(context, request.payload.operationId, request.payload.nativeRootToken); break;
          case 'FEED_COMMIT_REFRESH': state = await feed.commitRefresh(context, request.payload.operationId, request.payload.nativeRootToken, request.payload.items, request.payload.scrollY); break;
          case 'FEED_CANCEL_REFRESH': state = await feed.cancelRefresh(context, request.payload.operationId); break;
        }
        if (state?.pendingRefresh) {
          await browser.alarms.create(feedAlarm, { when: state.pendingRefresh.expiresAt });
        } else {
          await browser.alarms.clear(feedAlarm);
        }
        // 发起方已在响应里拿到新状态，不再回发通知，省去它随后的一次 FEED_GET
        await broadcastFeed(context.tabId);
        return state;
      }
    }
  };

  browser.runtime.onMessage.addListener((value: unknown, sender, respond) => {
    if (!value || typeof value !== 'object' || !('version' in value)) return;
    let request: Request;
    try {
      request = validateRequest(value);
      const role = roleOf(sender);
      if (request.type === 'HISTORY_QUERY' && role === 'history') {
        historyQueries.set(`${sender.tab?.id}:${sender.documentId}`, request.requestId);
      }
    } catch (error) {
      respond({ ok: false, error: {
        code: error instanceof AppError ? error.code : 'INVALID_REQUEST',
        message: errorMessage(error), retryable: false,
      } });
      return;
    }
    const operation = async (): Promise<Response> => {
      try {
        return { ok: true, data: await dispatch(request, sender) };
      } catch (error) {
        const known = error instanceof AppError;
        return { ok: false, error: {
          code: known ? error.code : 'STORAGE_WRITE_FAILED',
          message: known ? error.message : `操作未完成：${errorMessage(error)}`,
          retryable: known && error.retryable,
        } };
      }
    };
    const result = typeof sender.tab?.id === 'number' ? serializeTab(sender.tab.id, operation) : operation();
    void result.then(respond);
    return true;
  });

  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'history-export') return;
    let started = false;
    let cancelled = false;
    const timer = setTimeout(() => { cancelled = true; port.disconnect(); }, 60_000);
    port.onDisconnect.addListener(() => { cancelled = true; clearTimeout(timer); });
    port.onMessage.addListener((message: unknown) => {
      if (started) return;
      started = true;
      void (async () => {
        try {
          await initialize();
          if (!port.sender || roleOf(port.sender) !== 'history') throw new AppError('FORBIDDEN', '导出只能从浏览历史页面发起。');
          const data = object(message);
          if (data.version !== 1) throw new AppError('INVALID_REQUEST', '导出请求无效。');
          const key = accountKey(data.accountKey);
          port.postMessage({ type: 'start' });
          const result = await history.exportAccount(key, (chunk, sequence) => {
            if (cancelled) throw new AppError('EXPORT_CANCELLED', '导出已取消。');
            port.postMessage({ type: 'chunk', sequence, chunk });
          });
          if (!cancelled) port.postMessage({ type: 'complete', ...result });
        } catch (error) {
          if (!cancelled) port.postMessage({ type: 'error', message: errorMessage(error) });
        } finally {
          clearTimeout(timer);
        }
      })();
    });
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    void serializeTab(tabId, async () => {
      await initialize();
      await history.closeTab(tabId);
      await feed.closeTab(tabId);
      await clearTabFeedAlarms(tabId);
      await browser.storage.session.remove(`status:${tabId}`);
      for (const key of historyQueries.keys()) if (key.startsWith(`${tabId}:`)) historyQueries.delete(key);
    }).catch(() => undefined);
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    void initialize().then(async () => {
      if (alarm.name.startsWith('xplus-feed:')) {
        const expiredTabs = await feed.expirePending();
        await Promise.allSettled(expiredTabs.map((tabId) =>
          browser.tabs.sendMessage(tabId, { type: 'FEED_STATE_CHANGED' }, { frameId: 0 })));
        return;
      }
      if (alarm.name !== 'xplus-cleanup') return;
      const changedAccounts: AccountKey[] = [];
      const deleted = await history.cleanup((key) => changedAccounts.push(key));
      const tabs = await browser.tabs.query({});
      await feed.initialize(tabs.flatMap((tab) => typeof tab.id === 'number' ? [tab.id] : []));
      if (deleted > 0) {
        await Promise.allSettled(changedAccounts.map((key) => broadcastHistory(key, 'cleanup')));
      }
    }).catch(() => undefined);
  });
  browser.runtime.onStartup.addListener(() => { void initialize().catch(() => undefined); });
  browser.runtime.onInstalled.addListener(() => { void initialize().catch(() => undefined); });
});
