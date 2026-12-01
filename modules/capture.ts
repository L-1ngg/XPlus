import { rpc } from '../shared/messages';
import { AppError, errorMessage } from '../shared/errors';
import { jsonBytes, MESSAGE_BUDGET } from '../shared/limits';
import type { CaptureContext, CaptureEvent, PageRoute, PostSnapshot, Settings } from '../shared/types';
import { classifyCleanable, isVisible, POST_SELECTOR, readIdentity, readPost, readRoute } from './x-adapter';

export class CaptureEngine {
  private context: CaptureContext | null = null;
  private route: PageRoute | null = null;
  private settings: Settings;
  private nodes = new Map<Element, { snapshot: PostSnapshot; signature: string }>();
  private observer: IntersectionObserver;
  private observed = new Map<string, number>();
  private confirmed = new Set<string>();
  private inFlight = new Set<string>();
  private sentSignatures = new Map<string, string>();
  private blocked = new Set<string>();
  private rejected = new Set<string>();
  private queue = new Map<string, CaptureEvent>();
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<void> | null = null;
  private replay = false;
  private halted = false;
  private pendingBaseline: { accountKey: string | null; routeKey: string; postIds: Set<string> } | null = null;

  constructor(settings: Settings, private onStatus: (message: string) => void, private onSaved: () => void = () => undefined) {
    this.settings = settings;
    this.observer = new IntersectionObserver(() => this.checkVisibility(), { threshold: Array.from({ length: 21 }, (_, index) => index / 20) });
  }

  bind(context: CaptureContext | null, route: PageRoute): void {
    if (this.context?.contextId !== context?.contextId) {
      const baseline = !this.context && context && this.pendingBaseline?.accountKey === context.accountKey
        && this.pendingBaseline.routeKey === context.routeKey ? this.pendingBaseline.postIds : null;
      this.generation++;
      this.observed.clear();
      this.confirmed.clear();
      this.inFlight.clear();
      this.sentSignatures.clear();
      this.blocked.clear();
      if (baseline) this.blocked = new Set(baseline);
      this.pendingBaseline = null;
      this.rejected.clear();
      this.queue.clear();
      this.observer.disconnect();
      this.nodes.clear();
      this.halted = false;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.context = context;
    this.route = route;
    if (context?.status === 'active' && this.queue.size && !this.sending) void this.flush();
  }

  update(settings: Settings): void {
    if (settings.historyMode !== this.settings.historyMode || settings.enabled !== this.settings.enabled || settings.historyEnabled !== this.settings.historyEnabled) {
      this.generation++;
      for (const event of this.queue.values()) if (!this.confirmed.has(event.snapshot.postId) && !this.inFlight.has(event.snapshot.postId)) {
        this.observed.delete(event.snapshot.postId);
        this.sentSignatures.delete(event.snapshot.postId);
      }
      this.queue.clear();
      clearTimeout(this.timer);
      this.timer = undefined;
      this.halted = false;
      this.blocked = new Set([...document.querySelectorAll(POST_SELECTOR)]
        .filter((article) => isVisible(article, false, false)).map(readPost).filter((post) => post !== null).map((post) => post.postId));
      if (!this.context) {
        const identity = readIdentity();
        this.pendingBaseline = { accountKey: identity ? `handle:${identity.handle}` : null, routeKey: readRoute().key, postIds: new Set(this.blocked) };
      }
    }
    this.settings = settings;
    this.checkVisibility();
  }

  setReplaying(replay: boolean): void {
    this.replay = replay;
    if (!replay) this.checkVisibility();
  }

  scan(root: ParentNode): void {
    const articles = [...root.querySelectorAll(POST_SELECTOR)];
    if (root instanceof Element && root.matches(POST_SELECTOR)) articles.push(root);
    for (const article of articles) {
      const snapshot = readPost(article);
      if (!snapshot) continue;
      const signature = JSON.stringify(snapshot);
      const previous = this.nodes.get(article);
      this.nodes.set(article, { snapshot, signature });
      if (!previous) this.observer.observe(article);
    }
    this.prune();
    this.checkVisibility();
  }

  prune(): void {
    for (const article of this.nodes.keys()) {
      if (!article.isConnected) { this.observer.unobserve(article); this.nodes.delete(article); }
    }
    const connected = new Set([...this.nodes.values()].map((node) => node.snapshot.postId));
    for (const id of this.sentSignatures.keys()) if (!connected.has(id) && !this.queue.has(id)) this.sentSignatures.delete(id);
  }

  checkVisibility(): void {
    if (!this.context || this.context.status !== 'active' || !this.route || !this.settings.enabled || !this.settings.historyEnabled || this.halted || this.replay || this.route.kind === 'unsupported') return;
    // 详情策略下只有详情页的主推文会被记录，其他页面不必在每次滚动时逐条测量可见性
    if (this.settings.historyMode === 'detail' && this.route.kind !== 'detail') return;
    if (`handle:${readIdentity()?.handle}` !== this.context.accountKey || readRoute().key !== this.context.routeKey) return;
    for (const [article, { snapshot, signature }] of this.nodes) {
      if (this.settings.hidePromoted && classifyCleanable(article) === 'promoted-post') continue;
      const visible = isVisible(article, this.settings.historyMode === 'visible');
      if (!visible) {
        if (document.visibilityState === 'visible' && !isVisible(article, false)) this.blocked.delete(snapshot.postId);
        continue;
      }
      if (this.blocked.has(snapshot.postId) || this.rejected.has(snapshot.postId)) continue;
      if (this.inFlight.has(snapshot.postId)) continue;
      if (this.settings.historyMode === 'detail' && (this.route.kind !== 'detail' || this.route.detailPostId !== snapshot.postId)) continue;
      if (this.sentSignatures.get(snapshot.postId) === signature) continue;
      const now = Date.now();
      const previousTime = this.observed.get(snapshot.postId);
      const observedAt = previousTime ?? now;
      this.observed.set(snapshot.postId, observedAt);
      const previousEvent = this.queue.get(snapshot.postId);
      const event: CaptureEvent = {
        kind: !this.confirmed.has(snapshot.postId) || previousEvent?.kind === 'observe' ? 'observe' : 'enrich',
        contextId: this.context.contextId,
        episodeId: `${this.context.contextId}:${snapshot.postId}`,
        observedAt,
        contentObservedAt: now,
        snapshot,
      };
      if (previousEvent?.snapshot.textState === 'full' && event.snapshot.textState !== 'full') {
        event.snapshot = { ...event.snapshot, text: previousEvent.snapshot.text, textState: 'full' };
      }
      if (this.queue.size >= 100 && !this.queue.has(snapshot.postId)) {
        this.halted = true;
        this.onStatus('待保存记录过多，记录已暂停；请刷新 X 页面重试。');
        break;
      }
      this.queue.set(snapshot.postId, event);
      this.sentSignatures.set(snapshot.postId, signature);
      if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 250);
    }
  }

  async flush(allowRetiredVisit = false): Promise<void> {
    if (this.context?.status !== 'active') return;
    if (this.sending) {
      await this.sending;
      if (this.queue.size) return this.flush(allowRetiredVisit);
      return;
    }
    const generation = this.generation;
    const mode = this.settings.historyMode;
    this.sending = (async () => {
      while (this.queue.size && generation === this.generation && !this.halted) {
        const batch: CaptureEvent[] = [];
        for (const event of this.queue.values()) {
          if (batch.length >= 20 || jsonBytes({ events: [...batch, event], mode }) > MESSAGE_BUDGET - 2048) break;
          batch.push(event);
        }
        for (const event of batch) {
          this.queue.delete(event.snapshot.postId);
          this.inFlight.add(event.snapshot.postId);
        }
        for (let attempt = 0; attempt < 3; attempt++) {
          if (generation !== this.generation) return;
          if (!this.context || this.context.status !== 'active' || !allowRetiredVisit && (`handle:${readIdentity()?.handle}` !== this.context.accountKey || readRoute().key !== this.context.routeKey)) {
            if (generation === this.generation) for (const event of batch) if (!this.queue.has(event.snapshot.postId)) this.queue.set(event.snapshot.postId, event);
            return;
          }
          try {
            const results = await rpc('HISTORY_INGEST', { events: batch, mode });
            if (this.context?.contextId === batch[0]?.contextId) {
              for (const result of results) {
                if (result.accepted) this.confirmed.add(result.postId);
                else if (!this.confirmed.has(result.postId)) {
                  this.observed.delete(result.postId);
                  this.sentSignatures.delete(result.postId);
                }
              }
            }
            if (generation !== this.generation) return;
            for (const result of results) if (!result.accepted) {
              this.rejected.add(result.postId);
              if (result.code === 'STORAGE_FULL' || result.code === 'STORAGE_WRITE_FAILED') {
                this.halted = true;
                this.onStatus('存储不足或写入失败，记录已暂停；清理历史后刷新 X 页面。');
              }
            }
            if (results.some((result) => result.accepted)) this.onSaved();
            if (results.some((result) => result.accepted) && !this.halted) this.onStatus('已保存到本地');
            break;
          } catch (error) {
            if (generation !== this.generation) return;
            if (error instanceof AppError && ['POLICY_CHANGED', 'STALE_CONTEXT', 'DELETED_IN_THIS_VISIT'].includes(error.code)) return;
            if (attempt < 2 && error instanceof AppError && error.retryable) {
              await new Promise<void>((resolve) => setTimeout(resolve, attempt === 0 ? 500 : 2000));
              continue;
            }
            this.halted = true;
            this.queue.clear();
            this.onStatus(`记录暂停：${errorMessage(error)} 刷新 X 页面可重试。`);
            return;
          }
        }
      }
    })().finally(() => {
      this.inFlight.clear();
      this.sending = null;
      this.checkVisibility();
    });
    await this.sending;
  }

  destroy(): void {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.observer.disconnect();
    this.nodes.clear();
    this.queue.clear();
  }
}
