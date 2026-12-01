import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { CaptureEngine } from '../modules/capture';
import { PageCleaner } from '../modules/clean-page';
import { FeedView } from '../modules/feed-view';
import { HistoryPanel } from '../modules/history-panel';
import { ShareBridge } from '../modules/share-bridge';
import { classifyCleanable, POST_SELECTOR, readIdentity, readRoute } from '../modules/x-adapter';
import { rpc } from '../shared/messages';
import { AppError, errorMessage } from '../shared/errors';
import type { AccountKey, CaptureContext, CaptureProposal, ModuleStatus, SettingsState } from '../shared/types';

export default defineContentScript({
  matches: ['https://x.com/*', 'https://twitter.com/*'],
  allFrames: false,
  runAt: 'document_idle',
  async main(lifetime) {
    const pageInstanceId = crypto.randomUUID();
    let viewSequence = 0;
    let logicalKey = '';
    let context: CaptureContext | null = null;
    let settings: SettingsState;
    let needsRefresh = false;
    let stopped = false;
    let statusTimer: number | undefined;
    let frame = 0;
    let processing = false;
    let needsReconcile = false;
    let lastFeedExclusion = '';
    let historyTimer: number | undefined;
    const historyPanel = new HistoryPanel(() => settings?.values.enabled === true && settings.values.feedEnabled && readRoute().key === 'home:for-you');
    const dirty = new Set<ParentNode>();
    const delayed = new WeakSet<Element>();
    const timers = new Set<number>();
    const status: ModuleStatus = {
      accountKey: null, history: '正在识别页面…', feed: '等待首页', share: '关闭',
      cleanup: '未开启', updatedAt: Date.now(),
    };
    const later = (handler: () => void, milliseconds: number): number => {
      const timer = window.setTimeout(() => {
        timers.delete(timer);
        if (!stopped && lifetime.isValid) handler();
      }, milliseconds);
      timers.add(timer);
      return timer;
    };

    const report = (module: 'history' | 'feed' | 'share' | 'cleanup', message: string) => {
      if (status[module] === message) return;
      status[module] = message;
      status.updatedAt = Date.now();
      clearTimeout(statusTimer);
      if (statusTimer !== undefined) timers.delete(statusTimer);
      statusTimer = later(() => {
        statusTimer = undefined;
        void rpc('STATUS_UPDATE', { status: { ...status } }).catch(() => undefined);
      }, 200);
    };
    try {
      settings = await rpc('SETTINGS_GET', {});
    } catch {
      return;
    }
    if (lifetime.isInvalid) return;
    const cleaner = new PageCleaner(settings.values, (message) => report('cleanup', message));
    const capture = new CaptureEngine(settings.values, (message) => report('history', message), () => {
      // “所有看到的”策略下滚动时会连续写入，合并成每秒最多读一次
      historyTimer ??= later(() => { historyTimer = undefined; historyPanel.refresh(); }, 1000);
    });
    const share = new ShareBridge(settings.values, (message) => report('share', message));
    const feed = new FeedView((replay) => {
      if (!replay) {
        const primary = document.querySelector('[data-testid="primaryColumn"]') ?? document;
        cleaner.scan(document);
        capture.scan(primary);
        capture.prune();
      }
      capture.setReplaying(replay);
    }, () => capture.flush(), (message) => report('feed', message),
      (article) => !settings.values.hidePromoted || classifyCleanable(article) !== 'promoted-post');

    const describePage = () => {
      const identity = readIdentity();
      const route = readRoute();
      return {
        pageInstanceId, viewSequence,
        accountKey: identity ? `handle:${identity.handle}` as AccountKey : null,
        routeKey: route.kind === 'unsupported' ? 'unsupported:/' : route.key,
      };
    };
    const currentProposal = (): CaptureProposal | null => {
      const proposed = describePage();
      if (!proposed.accountKey || proposed.routeKey.startsWith('unsupported:') || proposed.routeKey === 'home:unknown') return null;
      return { ...proposed, accountKey: proposed.accountKey };
    };

    const reconcile = async (roots: ParentNode[]) => {
      if (stopped || lifetime.isInvalid) return;
      const scanClean = () => {
        for (const root of roots) {
          if (root instanceof Node && !root.isConnected && root !== document) continue;
          cleaner.scan(root);
        }
      };
      scanClean();
      const route = readRoute();
      const identity = readIdentity();
      const key = identity ? `handle:${identity.handle}` as AccountKey : null;
      status.accountKey = key;
      if (route.kind !== 'home' || route.feed === 'following') {
        feed.destroy();
        report('feed', route.kind === 'home' ? '“正在关注”不使用推荐回溯' : '当前页面不使用推荐回溯');
        const descriptor = describePage();
        const signature = `${descriptor.routeKey}:${descriptor.viewSequence}`;
        if (lastFeedExclusion !== signature) {
          try {
            await rpc('PAGE_CONTEXT_CHANGED', {
              pageInstanceId, viewSequence: descriptor.viewSequence, routeKey: descriptor.routeKey,
            });
            lastFeedExclusion = signature;
          } catch (error) {
            if (!(error instanceof AppError) || error.code !== 'STALE_CONTEXT') report('feed', errorMessage(error));
          }
        }
      } else lastFeedExclusion = '';
      historyPanel.sync(key, settings.values.enabled);
      if (!key || route.kind === 'home' && !route.feed) {
        capture.bind(context ? { ...context, status: 'paused' } : null, route);
        feed.destroy();
        share.reset();
        if (context?.status === 'active') {
          try { context = await rpc('CONTEXT_PAUSE', { contextId: context.contextId }); }
          catch { context = context ? { ...context, status: 'paused' } : null; }
        }
        report('history', !key ? '未识别到当前账号，记录已暂停' : '正在确认首页页签，记录已暂停');
        report('feed', !key ? '未识别到当前账号，推荐回溯已暂停' : '正在确认首页页签');
        return;
      }
      const nextLogicalKey = `${key}|${route.key}`;
      if (logicalKey !== nextLogicalKey) {
        viewSequence++;
        logicalKey = nextLogicalKey;
        const previous = context;
        if (previous) await capture.flush(true);
        context = null;
        capture.bind(null, route);
        feed.destroy();
        share.reset();
        needsRefresh = false;
        report('history', settings.values.historyMode === 'detail' ? '只记录打开过详情的推文' : '记录进入屏幕的推文');
        if (previous) await rpc('CONTEXT_CLOSE', { contextId: previous.contextId }).catch(() => undefined);
      }
      if (`handle:${readIdentity()?.handle}|${readRoute().key}` !== nextLogicalKey) return;
      if (route.kind === 'unsupported') {
        report('history', '此页面不记录浏览历史');
        return;
      }
      if (!context && !needsRefresh) {
        const proposed = currentProposal();
        if (!proposed) return;
        try {
          const opened = await rpc('CONTEXT_OPEN', proposed);
          const current = currentProposal();
          if (!current || current.accountKey !== proposed.accountKey || current.routeKey !== proposed.routeKey || current.viewSequence !== proposed.viewSequence) return;
          context = opened;
          capture.bind(context, route);
          const primary = document.querySelector('[data-testid="primaryColumn"]') ?? document;
          cleaner.scan(document);
          capture.scan(primary);
        } catch (error) {
          if (error instanceof AppError && error.code === 'STALE_CONTEXT') needsRefresh = true;
          report('history', `${errorMessage(error)}${needsRefresh ? ' 请刷新 X 页面。' : ''}`);
          return;
        }
      } else if (context?.status === 'paused') {
        const proposed = currentProposal();
        if (!proposed) return;
        try {
          const resumed = await rpc('CONTEXT_RESUME', { contextId: context.contextId, proposal: proposed });
          const current = currentProposal();
          if (!current || current.accountKey !== proposed.accountKey || current.routeKey !== proposed.routeKey || current.viewSequence !== proposed.viewSequence) return;
          context = resumed;
        } catch (error) {
          report('history', errorMessage(error));
          return;
        }
      }
      if (!context) return;
      capture.bind(context, route);
      scanClean();
      for (const root of roots) {
        if (root instanceof Node && !root.isConnected && root !== document) continue;
        capture.scan(root);
      }
      capture.prune();
      capture.checkVisibility();
      if (!settings.values.enabled || !settings.values.historyEnabled) report('history', '浏览历史记录已关闭');
      else if (status.history === '正在识别页面…' || status.history.includes('账号') || status.history.includes('确认首页')) report('history', settings.values.historyMode === 'detail' ? '只记录打开过详情的推文' : '记录进入屏幕的推文');
      if (settings.values.enabled && settings.values.feedEnabled && route.kind === 'home' && route.feed === 'for-you') {
        feed.bind(context);
        void feed.reconcile();
      } else feed.destroy();
    };

    const schedule = (root?: ParentNode) => {
      if (stopped || lifetime.isInvalid) return;
      needsReconcile = true;
      if (root && dirty.size < 100) dirty.add(root);
      else if (root) { dirty.clear(); dirty.add(document); }
      if (frame || processing) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (stopped || lifetime.isInvalid) return;
        processing = true;
        needsReconcile = false;
        const roots = dirty.size > 100 ? [document] : [...dirty];
        dirty.clear();
        void reconcile(roots).catch((error) => report('history', errorMessage(error))).finally(() => {
          processing = false;
          if (needsReconcile) schedule();
        });
      });
    };

    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (!target || target.closest('[data-xplus-root]')) continue;
        const article = target.closest(POST_SELECTOR);
        if (article) schedule(article);
        else if (record.type === 'childList') {
          let addedElement = false;
          for (const added of record.addedNodes) {
            if (added instanceof Element && !added.matches('[data-xplus-root]')) {
              addedElement = true;
              schedule(added);
              const newArticles = added.matches(POST_SELECTOR) ? [added] : [...added.querySelectorAll(POST_SELECTOR)];
              for (const element of newArticles) if (!delayed.has(element)) {
                delayed.add(element);
                later(() => { if (element.isConnected) schedule(element); }, 1500);
              }
            }
          }
          if (!addedElement && record.addedNodes.length) schedule(target.closest('section,aside') ?? target);
          if (record.removedNodes.length) schedule();
        } else schedule();
      }
    });
    mutations.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-selected', 'datetime', 'src', 'poster', 'data-testid'],
    });
    // style/class 只在根元素上有意义（主题切换）；不放进 subtree 监听，免得虚拟列表和悬停的每次样式改动都排队成记录
    const themeChanges = new MutationObserver(() => schedule());
    for (const root of [document.documentElement, document.body]) {
      themeChanges.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
    }

    const listener: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (message: unknown, sender, respond) => {
      if (sender.id !== browser.runtime.id || !message || typeof message !== 'object') return;
      const data = message as Record<string, unknown>;
      if (data.type === 'VERIFY_PAGE_CONTEXT' && typeof data.challenge === 'string') {
        respond({ challenge: data.challenge, ...describePage() });
      } else if (data.type === 'SETTINGS_CHANGED' && data.settings && typeof data.settings === 'object') {
        const next = data.settings as SettingsState;
        if (next.revision <= settings.revision) return;
        settings = next;
        share.update(settings.values);
        cleaner.update(settings.values);
        capture.update(settings.values);
        report('history', !settings.values.enabled || !settings.values.historyEnabled ? '浏览历史记录已关闭'
          : settings.values.historyMode === 'detail' ? '只记录打开过详情的推文' : '记录进入屏幕的推文');
        if (!settings.values.enabled || !settings.values.feedEnabled) feed.destroy();
        schedule();
      } else if (data.type === 'FEED_STATE_CHANGED') void feed.reconcile(true);
    };
    browser.runtime.onMessage.addListener(listener);
    lifetime.addEventListener(window, 'wxt:locationchange', () => schedule());
    lifetime.addEventListener(window, 'popstate', () => schedule());
    lifetime.addEventListener(window, 'pageshow', (event) => {
      if (event.persisted) {
        logicalKey = '';
        schedule(document);
      }
    });
    lifetime.addEventListener(window, 'pagehide', () => {
      share.reset();
      const closingContextId = context?.contextId;
      void capture.flush(true).catch(() => undefined).then(() => {
        if (closingContextId) return rpc('CONTEXT_CLOSE', { contextId: closingContextId }).catch(() => undefined);
      });
    });
    lifetime.addEventListener(document, 'visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      capture.checkVisibility();
      void rpc('SETTINGS_GET', {}).then((next) => {
        if (next.revision <= settings.revision || stopped) return;
        settings = next;
        cleaner.update(settings.values);
        capture.update(settings.values);
        share.update(settings.values);
        schedule();
      }).catch(() => undefined);
      schedule();
      void feed.reconcile(true);
      // 后台休眠期间的变更通知可能丢失，回到前台时重读一次
      historyPanel.refresh();
    });
    lifetime.addEventListener(window, 'scroll', () => capture.checkVisibility(), { passive: true });
    lifetime.addEventListener(window, 'resize', () => capture.checkVisibility(), { passive: true });
    // 页面没有 DOM 变化时也要能发现扩展已失效，否则旧界面一直留着，“清理复制链接”的租约也会一直被续期
    lifetime.setInterval(() => undefined, 5000);
    lifetime.onInvalidated(() => {
      stopped = true;
      mutations.disconnect();
      themeChanges.disconnect();
      // 扩展重新加载或停用后 runtime 可能已不存在；这里抛错会跳过后面的清理，旧界面就留在页面上
      browser.runtime?.onMessage.removeListener(listener);
      clearTimeout(statusTimer);
      cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      dirty.clear();
      // 先停回溯：它退出时会回调重新扫描净化与采集，放在后面会把刚撤掉的隐藏标记又加回去
      feed.destroy();
      capture.destroy();
      cleaner.destroy();
      share.destroy();
      historyPanel.destroy();
    });
    schedule(document);
  },
});
