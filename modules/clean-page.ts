import { classifyCleanable, POST_SELECTOR } from './x-adapter';
import type { Settings } from '../shared/types';

export class PageCleaner {
  private marked = new Set<HTMLElement>();
  private style = document.createElement('style');
  private settings: Settings;

  constructor(settings: Settings, private onStatus: (message: string) => void = () => undefined) {
    this.settings = settings;
    this.style.textContent = '[data-xplus-hidden]{display:none!important}';
    document.documentElement.append(this.style);
    this.report();
  }

  private report(): void {
    if (!this.settings.enabled) {
      this.onStatus('扩展已关闭');
      return;
    }
    const activeCount = [
      this.settings.hidePromoted,
      this.settings.hideTrends,
      this.settings.hideWhoToFollow,
      this.settings.hideSubscription,
    ].filter(Boolean).length;
    if (!activeCount) {
      this.onStatus('未开启');
      return;
    }
    this.onStatus(this.marked.size > 0
      ? `已开启 ${activeCount} 项 · 当前隐藏 ${this.marked.size} 处`
      : `已开启 ${activeCount} 项 · 当前页面暂无匹配项`);
  }

  update(settings: Settings): void {
    this.settings = settings;
    for (const element of this.marked) element.removeAttribute('data-xplus-hidden');
    this.marked.clear();
    this.scan(document);
  }

  scan(root: ParentNode): void {
    const candidates = [...root.querySelectorAll<HTMLElement>(`${POST_SELECTOR}, [data-testid="sidebarColumn"] aside, [data-testid="sidebarColumn"] section`)];
    if (root instanceof HTMLElement) candidates.unshift(root);
    for (const element of candidates) {
      const kind = classifyCleanable(element);
      const enabled = this.settings.enabled && (
        kind === 'promoted-post' && this.settings.hidePromoted
        || kind === 'trends' && this.settings.hideTrends
        || kind === 'who-to-follow' && this.settings.hideWhoToFollow
        || kind === 'subscription' && this.settings.hideSubscription
      );
      if (enabled) {
        const target = kind === 'promoted-post' ? element.closest<HTMLElement>('[data-testid="cellInnerDiv"]') ?? element : element;
        target.setAttribute('data-xplus-hidden', kind!);
        this.marked.add(target);
      } else {
        const target = element.matches(POST_SELECTOR) ? element.closest<HTMLElement>('[data-testid="cellInnerDiv"]') ?? element : element;
        if (this.marked.has(target)) {
          target.removeAttribute('data-xplus-hidden');
          this.marked.delete(target);
        }
      }
    }
    for (const element of this.marked) {
      if (!element.isConnected) {
        element.removeAttribute('data-xplus-hidden');
        this.marked.delete(element);
      }
    }
    this.report();
  }

  destroy(): void {
    for (const element of this.marked) element.removeAttribute('data-xplus-hidden');
    this.marked.clear();
    this.style.remove();
  }
}
