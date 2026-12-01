import { rpc } from '../shared/messages';
import { AppError, errorMessage } from '../shared/errors';
import { jsonBytes, MESSAGE_BUDGET } from '../shared/limits';
import type { CaptureContext, FeedTimeline, PostSnapshot } from '../shared/types';
import { findHomeMountPoint, findNativeFeedRefresh, findNativeTimeline, isVisible, POST_SELECTOR, readIdentity, readPost, readRoute } from './x-adapter';

const CONTROL_ICONS = {
  refresh: 'M20 11a8 8 0 1 0-2.34 5.66M20 4v7h-7',
  prev: 'M8.5 3.5L4 8l4.5 4.5M4 8h10.5a5.5 5.5 0 0 1 0 11H8',
  next: 'M15.5 3.5L20 8l-4.5 4.5M20 8H9.5a5.5 5.5 0 0 0 0 11H16',
} as const;

interface NativeFeedSnapshot {
  nodes: HTMLElement[];
  posts: Array<{ node: Element; postId: string }>;
}

export class FeedView {
  private toolbar: HTMLElement | null = null;
  private toolbarShadow: ShadowRoot | null = null;
  private toolbarAnchor: { viewportWidth: number; left: number } | null = null;
  private positionFrame = 0;
  private scrollFrame = 0;
  private controls: HTMLDivElement | null = null;
  private label: HTMLParagraphElement | null = null;
  private root: HTMLElement | null = null;
  private domBatches = new Map<string, NativeFeedSnapshot>();
  private replayList: HTMLDivElement | null = null;
  private replayStyle: HTMLStyleElement | null = null;
  private hiddenNative: HTMLElement | null = null;
  private displayedDom: NativeFeedSnapshot | null = null;
  private rootToken = '';
  private context: CaptureContext | null = null;
  private state: FeedTimeline | null = null;
  private busy = false;
  private initialized = false;
  private failedTarget = false;
  private claim: string | null = null;
  private refreshBaseline: { signature: string; articles: WeakSet<Element>; loading: boolean } | null = null;
  private signatures = new Map<string, string>();
  private work: Promise<void> = Promise.resolve();
  private reconcileQueued = false;
  private refreshRequested = false;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private displayedBatch: string | null = null;
  private replaying = false;
  private failure: string | null = null;
  private generation = 0;
  private schedulePosition = () => {
    if (this.positionFrame) return;
    this.positionFrame = requestAnimationFrame(() => {
      this.positionFrame = 0;
      this.positionToolbar();
    });
  };

  constructor(
    private onReplay: (active: boolean) => void,
    private flushHistory: () => Promise<void>,
    private onStatus: (status: string) => void,
    private acceptPost: (article: Element) => boolean = () => true,
  ) {}

  bind(context: CaptureContext): void {
    if (this.context?.contextId === context.contextId) return;
    this.generation++;
    this.unmount();
    this.context = context;
    this.initialized = false;
    this.state = null;
    this.failedTarget = false;
    this.claim = null;
    this.refreshBaseline = null;
    this.failure = null;
    this.busy = false;
    this.signatures.clear();
  }

  reconcile(refreshState = false): Promise<void> {
    this.refreshRequested ||= refreshState;
    if (this.reconcileQueued) return this.work;
    this.reconcileQueued = true;
    this.work = this.work.catch(() => undefined).then(async () => {
      this.reconcileQueued = false;
      const refresh = this.refreshRequested;
      this.refreshRequested = false;
      if (!this.context) return;
      const generation = this.generation;
      const context = this.context;
      try {
        await this.synchronize(refresh);
      } catch (error) {
        if (!this.current(context, generation)) return;
        this.onStatus(errorMessage(error));
        this.render(errorMessage(error));
      }
    });
    return this.work;
  }

  private async synchronize(refreshState: boolean): Promise<void> {
    const context = this.context;
    if (!context || context.status !== 'active') return;
    if (`handle:${readIdentity()?.handle}` !== context.accountKey || readRoute().key !== 'home:for-you') {
      this.unmount();
      return;
    }
    const id = context.contextId;
    const generation = this.generation;
    const native = findNativeTimeline();
    const mount = findHomeMountPoint();
    if (!mount) {
      if (this.claim) {
        const state = await rpc('FEED_CANCEL_REFRESH', { contextId: id, operationId: this.claim });
        if (!this.adopt(state, context, generation)) return;
        this.claim = null;
        this.refreshBaseline = null;
        this.failedTarget = true;
      }
      this.unmount();
      this.onStatus('未识别到安全的首页展示区域');
      return;
    }
    const overwritten = this.displayedDom !== null && !this.matchesDisplayedDom();
    if (overwritten) {
      this.restoreNative();
      this.replaying = false;
      this.onReplay(false);
    }
    if (this.root !== native || overwritten) {
      const previous = this.root;
      this.restoreNative();
      this.root = native;
      this.signatures.clear();
      if (!this.claim) {
        this.domBatches.clear();
        this.rootToken = crypto.randomUUID();
        this.initialized = false;
        this.failedTarget = false;
        this.failure = null;
        if (previous) {
          await rpc('FEED_INVALIDATE', { contextId: id });
          if (!this.current(context, generation)) return;
        }
      }
    }
    this.mount();
    this.syncTheme();
    if (!this.state || !this.initialized || refreshState) {
      const state = await rpc('FEED_GET', { contextId: id });
      if (!this.adopt(state, context, generation)) return;
    }
    const items = this.readItems();
    const connected = new Set(items.map((item) => item.postId));
    for (const postId of this.signatures.keys()) if (!connected.has(postId)) this.signatures.delete(postId);
    if (this.state?.pendingRefresh && !this.claim) {
      const state = await rpc('FEED_CANCEL_REFRESH', { contextId: id, operationId: this.state.pendingRefresh.operationId });
      if (!this.adopt(state, context, generation)) return;
      this.failedTarget = true;
    }
    if (!this.initialized && this.state && !this.state.pendingRefresh) {
      this.initialized = !!native && !!items.length;
      if (native && items.length && !this.failedTarget) {
        try {
          const state = await rpc('FEED_ATTACH_LIVE', {
            contextId: id, nativeRootToken: this.rootToken, items: this.messageItems(items), scrollY: scrollY,
          });
          if (!this.adopt(state, context, generation)) return;
        } catch (error) {
          if (!this.current(context, generation)) return;
          if (!(error instanceof AppError) || error.code !== 'STALE_FEED_STATE' || this.domBatches.size) throw error;
          const state = await rpc('FEED_GET', { contextId: id });
          if (!this.adopt(state, context, generation)) return;
          if (state.pendingRefresh || !state.batches.length) throw error;
          this.failedTarget = true;
          const latest = state.batches.at(-1)!;
          if (state.batches[state.cursor]?.batchId !== latest.batchId) {
            const moved = await rpc('FEED_MOVE', {
              contextId: id, batchId: latest.batchId, expectedRevision: state.revision, scrollY,
            });
            if (!this.adopt(moved, context, generation)) return;
          }
        }
      }
    }
    if (!this.state || !this.current(context, generation)) return;
    if (this.claim) {
      const operationId = this.claim;
      const pending = this.state.pendingRefresh;
      if (!pending || pending.operationId !== this.claim) {
        this.failedTarget = true;
        this.claim = null;
        this.refreshBaseline = null;
        this.render('推荐刷新失败，已保留原来的批次。');
        return;
      }
      const baseline = this.refreshBaseline;
      const articles = this.root ? [...this.root.querySelectorAll(POST_SELECTOR)] : [];
      const loading = !items.length || this.root?.getAttribute('aria-busy') === 'true'
        || [...this.root?.querySelectorAll('[role="progressbar"], [aria-busy="true"]') ?? []]
          .some(element => !element.closest(POST_SELECTOR) && isVisible(element, false, false));
      if (baseline && loading) baseline.loading = true;
      const changed = baseline && items.length && !loading && (
        items.map(item => item.postId).join('|') !== baseline.signature
        || baseline.loading
        || articles.length > 0 && articles.every(article => !baseline.articles.has(article))
      );
      if (native && changed) {
        try {
          const state = await rpc('FEED_COMMIT_REFRESH', {
            contextId: id, operationId, nativeRootToken: this.rootToken,
            items: this.messageItems(items), scrollY: 0,
          });
          if (!this.adopt(state, context, generation)) return;
          this.claim = null;
          this.refreshBaseline = null;
          this.failedTarget = false;
          this.signatures.clear();
        } catch (error) {
          if (!this.current(context, generation)) return;
          const state = await rpc('FEED_CANCEL_REFRESH', { contextId: id, operationId }).catch(() => null);
          if (state && !this.adopt(state, context, generation)) return;
          this.failedTarget = true;
          this.claim = null;
          this.refreshBaseline = null;
          throw error;
        }
      }
    }
    if (this.state.pendingRefresh) {
      clearTimeout(this.deadline);
      this.deadline = setTimeout(() => {
        if (!this.current(context, generation)) return;
        void this.reconcile(true);
      }, Math.min(100, Math.max(1, this.state.pendingRefresh.expiresAt - Date.now() + 30)));
    } else clearTimeout(this.deadline);
    if (!this.replaying && !this.state.pendingRefresh && !this.failedTarget && this.hasLiveBinding(context)
      && this.state.batches[this.state.cursor]?.batchId === this.state.liveBinding?.batchId) {
      const changed = items.filter((item) => this.signatures.get(item.postId) !== JSON.stringify(item));
      for (let offset = 0; offset < changed.length;) {
        const part = this.messageItems(changed.slice(offset));
        if (!part.length) break;
        const state = await rpc('FEED_CAPTURE', { contextId: id, nativeRootToken: this.rootToken, items: part, scrollY });
        if (!this.adopt(state, context, generation)) return;
        part.forEach((item) => this.signatures.set(item.postId, JSON.stringify(item)));
        offset += part.length;
      }
    }
    this.render();
  }

  private current(context: CaptureContext, generation: number, allowRootChange = false): boolean {
    return generation === this.generation && this.context?.contextId === context.contextId
      && `handle:${readIdentity()?.handle}` === context.accountKey && readRoute().key === context.routeKey
      && (allowRootChange || !this.root || this.root.isConnected && findNativeTimeline() === this.root);
  }

  private adopt(state: FeedTimeline, context: CaptureContext, generation: number): boolean {
    if (!this.current(context, generation)) return false;
    this.state = state;
    return true;
  }

  private readItems(): PostSnapshot[] {
    if (!this.root) return [];
    return [...this.root.querySelectorAll(POST_SELECTOR)].filter((article) => !article.closest('[data-xplus-hidden]') && this.acceptPost(article))
      .map(readPost).filter((item): item is PostSnapshot => item !== null).slice(-200);
  }

  private messageItems(items: PostSnapshot[]): PostSnapshot[] {
    const result: PostSnapshot[] = [];
    for (const item of items) {
      if (result.length >= 200 || jsonBytes([...result, item]) > MESSAGE_BUDGET - 4096) break;
      result.push(item);
    }
    return result;
  }

  private hasLiveBinding(context: CaptureContext): boolean {
    const binding = this.state?.liveBinding;
    return !!binding && !!this.root?.isConnected && binding.documentId === context.documentId
      && binding.viewSequence === context.viewSequence && binding.nativeRootToken === this.rootToken;
  }

  private mount(): void {
    if (!this.toolbar?.isConnected) {
      this.toolbar?.remove();
      this.toolbarAnchor = null;
      this.toolbar = document.createElement('div');
      this.toolbar.dataset.xplusRoot = 'feed-controls';
      this.toolbarShadow = this.toolbar.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        :host{position:fixed;display:block;width:40px;z-index:100;color:var(--xp-fg);font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
        *{box-sizing:border-box}
        .controls{display:flex;flex-direction:column;align-items:center;gap:6px}
        .xp-btn{display:flex;align-items:center;justify-content:center;border:1px solid var(--xp-border);border-radius:8px;background:var(--xp-bg);color:inherit;font:inherit;cursor:pointer;transition:background 150ms}
        .xp-btn:hover:not(:disabled):not([aria-disabled="true"]){background:color-mix(in srgb,var(--xp-fg) 7%,var(--xp-bg))}
        .xp-btn:focus-visible{outline:2px solid #1d9bf0;outline-offset:3px}
        .xp-btn:disabled,.xp-btn[aria-disabled="true"]{opacity:.48;cursor:not-allowed;pointer-events:none}
        .xp-btn svg{width:16px;height:16px;flex:0 0 16px}
        .xp-btn-refresh{flex-direction:column;width:40px;height:80px;padding:8px;gap:6px}
        .xp-btn-label{writing-mode:vertical-rl;letter-spacing:1px;white-space:nowrap;flex-shrink:0}
        .xp-btn-prev,.xp-btn-next{width:40px;height:40px;padding:0}
        .xp-btn-refresh[data-loading="true"] svg{animation:rolling 800ms linear infinite}
        .label{position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
        @keyframes rolling{to{transform:rotate(360deg)}}
        @media(max-width:680px){
          :host{width:172px}
          .controls{flex-direction:row}
          .xp-btn-refresh{flex-direction:row;width:80px;height:40px}
          .xp-btn-label{writing-mode:horizontal-tb;letter-spacing:0}
        }
        @media(prefers-reduced-motion:reduce){.xp-btn{transition:none}.xp-btn-refresh[data-loading="true"] svg{animation:none}}
      `;
      this.controls = document.createElement('div');
      this.controls.className = 'controls';
      this.controls.setAttribute('role', 'group');
      this.controls.setAttribute('aria-label', '推荐批次回溯');
      this.controls.setAttribute('aria-describedby', 'feed-status');
      this.label = document.createElement('p');
      this.label.id = 'feed-status';
      this.label.className = 'label';
      this.label.setAttribute('role', 'status');
      this.label.setAttribute('aria-live', 'polite');
      this.toolbarShadow.append(style, this.controls, this.label);
      for (const event of ['keydown', 'keypress', 'keyup']) this.toolbar.addEventListener(event, (input) => input.stopPropagation());
      document.body.append(this.toolbar);
      window.addEventListener('resize', this.schedulePosition, { passive: true });
    }
    this.positionToolbar();
  }

  private positionToolbar(): void {
    if (!this.toolbar?.isConnected) return;
    if (this.replayList?.isConnected && this.replayStyle) {
      const width = this.replayList.getBoundingClientRect().width;
      const css = `
        [data-xplus-native-hidden]{position:absolute!important;visibility:hidden!important;pointer-events:none!important;width:${width}px!important;height:0!important;overflow:hidden!important}
        [data-xplus-feed-replay]>[data-testid="cellInnerDiv"]{position:relative!important;transform:none!important;top:auto!important;bottom:auto!important}
      `;
      if (this.replayStyle.textContent !== css) this.replayStyle.textContent = css;
    }
    const width = this.toolbar.offsetWidth;
    const height = this.toolbar.offsetHeight;
    if (this.toolbarAnchor?.viewportWidth !== innerWidth) this.toolbarAnchor = null;
    let left = this.toolbarAnchor?.left ?? innerWidth - width - 16;
    if (!this.toolbarAnchor && innerWidth > 680) {
      const sidebar = document.querySelector('[data-testid="sidebarColumn"]')?.getBoundingClientRect();
      if (sidebar && sidebar.width > 0 && sidebar.left >= 0 && sidebar.right + width + 20 <= innerWidth) {
        left = sidebar.right + 12;
        this.toolbarAnchor = { viewportWidth: innerWidth, left };
      }
    }
    const top = innerWidth <= 680 ? innerHeight - height - 88 : 96;
    this.toolbar.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
    this.toolbar.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 16))}px`;
  }

  private syncTheme(): void {
    if (!this.toolbar) return;
    const body = getComputedStyle(document.body);
    const primary = getComputedStyle(document.querySelector('[data-testid="primaryColumn"]') ?? document.body);
    const background = primary.backgroundColor === 'rgba(0, 0, 0, 0)' ? body.backgroundColor : primary.backgroundColor;
    this.toolbar.style.setProperty('font-family', primary.fontFamily);
    this.toolbar.style.setProperty('--xp-bg', background === 'rgba(0, 0, 0, 0)' ? '#fff' : background);
    this.toolbar.style.setProperty('--xp-fg', primary.color);
    this.toolbar.style.setProperty('--xp-border', primary.borderLeftColor || 'rgb(83,100,113)');
  }

  private render(error?: string): void {
    if (error) this.failure = error;
    const state = this.state;
    const context = this.context;
    if (!this.controls || !this.label || !state || !context) return;
    const selected = state.batches[state.cursor];
    const isLive = !!selected && this.hasLiveBinding(context) && selected.batchId === state.liveBinding?.batchId;
    const refreshing = !!state.pendingRefresh && !!this.claim;
    let scrollTarget: number | null = null;
    if (isLive || refreshing) {
      const wasDisplaying = this.displayedBatch !== null;
      this.restoreNative();
      if (wasDisplaying && selected && !refreshing) scrollTarget = selected.scrollY;
      if (isLive && !this.displayedDom && !state.pendingRefresh) {
        const snapshot = this.readDom();
        if (snapshot) {
          this.domBatches.set(selected.batchId, snapshot);
        }
      }
    } else if (selected && this.displayedBatch !== selected.batchId && (!this.failedTarget || this.domBatches.has(selected.batchId))) {
      const snapshot = this.domBatches.get(selected.batchId);
      if (snapshot && this.validDom(snapshot)) {
        if (!this.replaying) {
          this.replaying = true;
          this.onReplay(true);
        }
        const restored = this.restoreDom(snapshot);
        if (restored) {
          this.displayedDom = restored;
          this.displayedBatch = selected.batchId;
          scrollTarget = selected.scrollY;
        } else {
          this.domBatches.delete(selected.batchId);
          this.failure = '这批原生推荐已不可用，请返回其他批次。';
        }
      } else {
        this.domBatches.delete(selected.batchId);
        this.failure = '这批原生推荐已被页面更新，无法原样恢复。';
      }
    }
    const retainedIds = new Set(state.batches.map(batch => batch.batchId));
    for (const batchId of this.domBatches.keys()) if (!retainedIds.has(batchId)) this.domBatches.delete(batchId);
    const available = state.batches.filter(batch => this.domBatches.has(batch.batchId));
    const previous = state.batches.slice(0, state.cursor).some(batch => this.domBatches.has(batch.batchId));
    const next = state.batches.slice(state.cursor + 1).some(batch => this.domBatches.has(batch.batchId));
    const replay = this.displayedDom !== null;
    if (this.replaying !== (replay || refreshing) && (replay || refreshing || scrollTarget === null && !this.scrollFrame)) {
      this.replaying = replay || refreshing;
      this.onReplay(this.replaying);
    }
    const make = (kind: keyof typeof CONTROL_ICONS, label: string, disabled: boolean, action: () => Promise<void>, className: string) => {
      let button = this.controls!.querySelector<HTMLButtonElement>(`.${className}`);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = `xp-btn ${className}`;
        button.setAttribute('aria-label', label);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.75');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', CONTROL_ICONS[kind]);
        svg.append(path);
        button.append(svg);
        if (kind === 'refresh') {
          const text = document.createElement('span');
          text.className = 'xp-btn-label';
          text.textContent = label;
          button.append(text);
        }
        button.addEventListener('click', () => {
          if (this.busy || this.state?.pendingRefresh) return;
          this.failure = null;
          this.busy = true;
          this.render();
          const generation = this.generation;
          this.work = this.work.catch(() => undefined).then(() => generation === this.generation ? action() : undefined).catch((failure: unknown) => {
            if (!this.current(context, generation)) return;
            this.onStatus(errorMessage(failure));
            this.render(errorMessage(failure));
            if (failure instanceof AppError && failure.code === 'STALE_FEED_STATE') void this.reconcile(true);
          }).finally(() => {
            if (generation === this.generation) {
              this.busy = false;
              if (this.current(context, generation)) this.render();
            }
          });
        });
        this.controls!.append(button);
      }
      button.disabled = disabled;
      const unavailable = disabled || this.busy || !!state.pendingRefresh;
      button.setAttribute('aria-disabled', String(unavailable));
      if (kind === 'refresh') button.dataset.loading = String(this.busy || !!state.pendingRefresh);
    };
    const nativeRefreshAvailable = !!findNativeFeedRefresh();
    const canReconnect = this.failedTarget && !this.displayedDom && this.domBatches.size === 0 && !!this.readDom();
    make('refresh', '换一换', !selected || !this.domBatches.has(selected.batchId) && !canReconnect || !nativeRefreshAvailable, () => this.refresh(), 'xp-btn-refresh');
    make('prev', '上一批', !previous, () => this.move(-1), 'xp-btn-prev');
    make('next', '下一批', !next, () => this.move(1), 'xp-btn-next');
    const position = selected ? available.findIndex(batch => batch.batchId === selected.batchId) + 1 : 0;
    this.label.textContent = this.failure ?? (state.pendingRefresh ? '正在更新推荐，原来的批次仍已保存…'
      : canReconnect ? '推荐刷新未完成，点击“换一换”重新连接原生推荐。'
      : this.failedTarget ? '推荐刷新未完成，原来的批次和前进分支均已保留。'
      : !selected ? '等待“为你推荐”加载…'
      : !position ? '尚未识别到可回看的原生推荐'
      : isLive ? `实时推荐 · 第 ${position} / ${available.length} 批`
      : `正在回看第 ${position} / ${available.length} 批`);
    if (!nativeRefreshAvailable) this.label.textContent += ' · 原生首页刷新入口不可用';
    this.onStatus(this.label.textContent);
    if (scrollTarget !== null) {
      cancelAnimationFrame(this.scrollFrame);
      const generation = this.generation;
      const top = scrollTarget;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = 0;
        if (this.toolbar?.isConnected && this.current(context, generation)) {
          window.scrollTo(0, top);
          if (this.replaying && !this.displayedDom && !this.state?.pendingRefresh) {
            this.replaying = false;
            this.onReplay(false);
          }
        }
      });
    }
    this.positionToolbar();
  }

  private readDom(): NativeFeedSnapshot | null {
    if (!this.root) return null;
    const posts = [...this.root.querySelectorAll(POST_SELECTOR)].flatMap(node => {
      const snapshot = readPost(node);
      return snapshot ? [{ node, postId: snapshot.postId }] : [];
    });
    if (!posts.length || posts.length > 200) return null;
    const first = posts[0]!.node;
    const container = (first.closest('[data-testid="cellInnerDiv"]') ?? first).parentElement;
    if (!container || !this.root.contains(container) || posts.some(({ node }) =>
      (node.closest('[data-testid="cellInnerDiv"]') ?? node).parentElement !== container)) return null;
    const nodes = [...new Set(posts.map(({ node }) => (node.closest('[data-testid="cellInnerDiv"]') ?? node) as HTMLElement))];
    return { nodes, posts };
  }

  private validDom(snapshot: NativeFeedSnapshot): boolean {
    return snapshot.posts.every(({ node, postId }) =>
      snapshot.nodes.some(root => root === node || root.contains(node)) && readPost(node)?.postId === postId);
  }

  private matchesDisplayedDom(): boolean {
    const snapshot = this.displayedDom;
    return !!snapshot && !!this.replayList?.isConnected && this.replayList.parentElement === this.root?.parentElement
      && snapshot.nodes.length === this.replayList.childNodes.length
      && snapshot.nodes.every((node, index) => this.replayList!.childNodes[index] === node)
      && this.validDom(snapshot);
  }

  private restoreDom(snapshot: NativeFeedSnapshot): NativeFeedSnapshot | null {
    if (!this.root?.isConnected || !this.root.parentElement || !this.validDom(snapshot)
      || snapshot.nodes.some(node => node.isConnected && node.parentNode !== this.replayList)) return null;
    if (!this.replayList) {
      this.replayList = document.createElement('div');
      this.replayList.dataset.xplusFeedReplay = '';
      this.replayList.setAttribute('role', 'region');
      this.replayList.setAttribute('aria-label', '历史推荐');
      this.replayStyle = document.createElement('style');
      this.replayStyle.dataset.xplusRoot = 'feed-replay-style';
      document.documentElement.append(this.replayStyle);
      this.root.after(this.replayList);
      this.hiddenNative = this.root;
      this.hiddenNative.dataset.xplusNativeHidden = '';
      this.positionToolbar();
    }
    const current = [...this.replayList.children];
    const shared = Math.min(current.length, snapshot.nodes.length);
    for (let index = 0; index < shared; index++) {
      if (current[index] !== snapshot.nodes[index]) current[index]!.replaceWith(snapshot.nodes[index]!);
    }
    for (let index = shared; index < snapshot.nodes.length; index++) this.replayList.append(snapshot.nodes[index]!);
    for (let index = shared; index < current.length; index++) current[index]!.remove();
    return snapshot;
  }

  private restoreNative(): void {
    this.replayList?.remove();
    this.replayStyle?.remove();
    this.hiddenNative?.removeAttribute('data-xplus-native-hidden');
    this.replayList = null;
    this.replayStyle = null;
    this.hiddenNative = null;
    this.displayedDom = null;
    this.displayedBatch = null;
  }

  private async flushLive(): Promise<void> {
    const context = this.context;
    if (!context || !this.state || this.replaying || !this.hasLiveBinding(context)
      || this.state.batches[this.state.cursor]?.batchId !== this.state.liveBinding?.batchId) return;
    const generation = this.generation;
    await this.flushHistory();
    if (!this.current(context, generation)) return;
    const items = this.readItems();
    for (let offset = 0; offset < items.length;) {
      const part = this.messageItems(items.slice(offset));
      const state = await rpc('FEED_CAPTURE', { contextId: context.contextId, nativeRootToken: this.rootToken, items: part, scrollY });
      if (!this.adopt(state, context, generation)) return;
      offset += part.length;
    }
    const snapshot = this.readDom();
    const batchId = this.state.liveBinding?.batchId;
    if (snapshot && batchId) {
      this.domBatches.set(batchId, snapshot);
    }
  }

  private async move(direction: number): Promise<void> {
    const context = this.context;
    if (!context || !this.state) return;
    const generation = this.generation;
    await this.flushLive();
    if (!this.current(context, generation) || !this.state) return;
    const candidates = direction < 0 ? this.state.batches.slice(0, this.state.cursor).reverse()
      : this.state.batches.slice(this.state.cursor + 1);
    const target = candidates.find(batch => this.domBatches.has(batch.batchId));
    if (!target) return;
    const live = target.batchId === this.state.liveBinding?.batchId && this.hasLiveBinding(context);
    if (!live) {
      const snapshot = this.domBatches.get(target.batchId)!;
      if (!this.validDom(snapshot) || snapshot.nodes.some(node => node.isConnected && node.parentNode !== this.replayList)) {
        this.domBatches.delete(target.batchId);
        throw new AppError('ADAPTER_UNAVAILABLE', '这批原生推荐已被页面更新，无法原样恢复。');
      }
    }
    const state = await rpc('FEED_MOVE', { contextId: context.contextId, batchId: target.batchId, expectedRevision: this.state.revision, scrollY });
    this.adopt(state, context, generation);
  }

  private async refresh(): Promise<void> {
    const context = this.context;
    if (!context || !this.state) return;
    if (!findNativeFeedRefresh()) throw new AppError('ADAPTER_UNAVAILABLE', '未识别到原生首页刷新入口，请使用 X 原生页面。');
    const generation = this.generation;
    await this.flushLive();
    if (!this.current(context, generation) || !this.state) return;
    const base = this.state.batches[this.state.cursor];
    if (!base) return;
    const operationId = crypto.randomUUID();
    let prepared: FeedTimeline | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        prepared = await rpc('FEED_PREPARE_REFRESH', {
          contextId: context.contextId, operationId, baseBatchId: base.batchId, expectedRevision: this.state.revision,
        });
        break;
      } catch (error) {
        if (!this.current(context, generation)) return;
        if (!(error instanceof AppError) || !error.retryable || attempt === 2) throw error;
      }
    }
    if (prepared && this.adopt(prepared, context, generation)) {
      try {
        if (!findNativeFeedRefresh()) throw new AppError('ADAPTER_UNAVAILABLE', '原生首页刷新入口已不可用，原来的批次仍已保存。');
        const state = await rpc('FEED_CLAIM_REFRESH', {
          contextId: context.contextId, operationId, nativeRootToken: this.rootToken,
        });
        if (!this.adopt(state, context, generation)) return;
        this.claim = operationId;
        this.failedTarget = false;
        this.restoreNative();
        this.render();
        window.scrollTo({ top: 0, behavior: 'instant' });
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        if (!this.current(context, generation, true)) return;
        const native = findNativeTimeline();
        const mount = findHomeMountPoint();
        const home = findNativeFeedRefresh();
        if (!native || !mount || !home) throw new AppError('ADAPTER_UNAVAILABLE', '原生首页刷新入口已不可用，原来的批次仍已保存。');
        if (this.root !== native) {
          this.restoreNative();
          this.root = native;
          this.signatures.clear();
          this.mount();
        }
        this.refreshBaseline = {
          signature: this.readItems().map(item => item.postId).join('|'),
          articles: new WeakSet(this.root?.querySelectorAll(POST_SELECTOR) ?? []),
          loading: false,
        };
        const preventNavigation = (event: MouseEvent) => {
          if (event.target instanceof Node && home.contains(event.target)) event.preventDefault();
        };
        window.addEventListener('click', preventNavigation);
        try { home.click(); }
        finally { window.removeEventListener('click', preventNavigation); }
        this.deadline = setTimeout(() => void this.reconcile(true), 100);
      } catch (error) {
        const state = await rpc('FEED_CANCEL_REFRESH', { contextId: context.contextId, operationId }).catch(() => null);
        if (state && !this.adopt(state, context, generation)) return;
        this.claim = null;
        this.refreshBaseline = null;
        this.failedTarget = true;
        throw error;
      }
    }
  }

  unmount(): void {
    this.restoreNative();
    this.toolbar?.remove();
    window.removeEventListener('resize', this.schedulePosition);
    cancelAnimationFrame(this.positionFrame);
    cancelAnimationFrame(this.scrollFrame);
    this.positionFrame = 0;
    this.scrollFrame = 0;
    this.toolbar = null;
    this.toolbarShadow = null;
    this.toolbarAnchor = null;
    this.controls = null;
    this.label = null;
    this.domBatches.clear();
    this.displayedDom = null;
    this.root = null;
    this.rootToken = '';
    this.displayedBatch = null;
    this.onReplay(false);
    this.replaying = false;
    clearTimeout(this.deadline);
  }

  destroy(): void {
    this.generation++;
    this.unmount();
    this.context = null;
    this.state = null;
    this.busy = false;
    this.claim = null;
    this.refreshBaseline = null;
  }
}
