import { classifyCleanable, findSidebarSlots, POST_SELECTOR, resolveSidebarCardTarget, type CleanKind } from './x-adapter';
import type { Settings } from '../shared/types';

export class PageCleaner {
  private marked = new Set<HTMLElement>();
  private shells = new Set<HTMLElement>();
  private style = document.createElement('style');
  private settings: Settings;

  constructor(settings: Settings, private onStatus: (message: string) => void = () => undefined) {
    this.settings = settings;
    this.style.textContent = '[data-xplus-hidden],[data-xplus-hidden-shell]{display:none!important}';
    document.documentElement.append(this.style);
    this.report();
  }

  private isKindEnabled(kind: CleanKind | null): kind is CleanKind {
    return Boolean(this.settings.enabled && (
      kind === 'promoted-post' && this.settings.hidePromoted
      || kind === 'trends' && this.settings.hideTrends
      || kind === 'who-to-follow' && this.settings.hideWhoToFollow
      || kind === 'subscription' && this.settings.hideSubscription
    ));
  }

  private clearAll(): void {
    for (const element of this.marked) element.removeAttribute('data-xplus-hidden');
    for (const shell of this.shells) shell.removeAttribute('data-xplus-hidden-shell');
    this.marked.clear();
    this.shells.clear();
  }

  private isEmptyDivider(node: Element): boolean {
    return (
      !node.hasAttribute('data-xplus-root')
      && !node.textContent?.trim()
      && !node.querySelector('img, video, svg, input, form, nav, a, button, [data-xplus-root]')
    );
  }

  private syncSidebarShells(): void {
    for (const shell of this.shells) shell.removeAttribute('data-xplus-hidden-shell');
    this.shells.clear();
    const sidebar = document.querySelector<HTMLElement>('[data-testid="sidebarColumn"]');
    if (!sidebar) return;
    for (const item of this.marked) {
      if (!sidebar.contains(item)) continue;
      let node: HTMLElement = item;
      let parent = item.parentElement;
      while (parent && parent !== sidebar) {
        for (const adjacent of [node.previousElementSibling, node.nextElementSibling]) {
          if (adjacent instanceof HTMLElement && this.isEmptyDivider(adjacent) && !adjacent.hasAttribute('data-xplus-hidden-shell')) {
            adjacent.setAttribute('data-xplus-hidden-shell', '');
            this.shells.add(adjacent);
          }
        }
        if (parent.querySelector('[data-xplus-root], nav, form[role="search"], input[data-testid="SearchBox_Search_Input"]')) break;
        const allHiddenOrEmpty = [...parent.children].every((child) =>
          child.hasAttribute('data-xplus-hidden')
          || child.hasAttribute('data-xplus-hidden-shell')
          || this.isEmptyDivider(child),
        );
        if (!allHiddenOrEmpty) break;
        if (!parent.hasAttribute('data-xplus-hidden')) {
          parent.setAttribute('data-xplus-hidden-shell', '');
          this.shells.add(parent);
        }
        node = parent;
        parent = parent.parentElement;
      }
    }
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
    this.clearAll();
    this.scan(document);
  }

  scan(root: ParentNode): void {
    const tweets = [...root.querySelectorAll<HTMLElement>(POST_SELECTOR)];
    if (root instanceof HTMLElement && root.matches(POST_SELECTOR)) tweets.unshift(root);
    for (const article of tweets) {
      const kind = classifyCleanable(article);
      const target = article.closest<HTMLElement>('[data-testid="cellInnerDiv"]') ?? article;
      if (this.isKindEnabled(kind)) {
        target.setAttribute('data-xplus-hidden', kind);
        this.marked.add(target);
      } else if (this.marked.has(target) && target.getAttribute('data-xplus-hidden') === 'promoted-post') {
        target.removeAttribute('data-xplus-hidden');
        this.marked.delete(target);
      }
    }

    const touchesSidebar = root === document
      || (root instanceof Element && (Boolean(root.closest('[data-testid="sidebarColumn"]')) || Boolean(root.querySelector('[data-testid="sidebarColumn"]'))));
    if (touchesSidebar) {
      const sidebar = document.querySelector<HTMLElement>('[data-testid="sidebarColumn"]');
      if (sidebar) {
        const sidebarCandidates = [
          ...findSidebarSlots(sidebar),
          ...sidebar.querySelectorAll<HTMLElement>('aside, section, [role="complementary"], [data-testid="news_sidebar"], [data-testid*="upsell" i]'),
        ];
        const nextSidebarMarked = new Map<HTMLElement, CleanKind>();
        for (const candidate of sidebarCandidates) {
          const kind = classifyCleanable(candidate);
          if (!this.isKindEnabled(kind)) continue;
          const target = resolveSidebarCardTarget(candidate);
          if (! [...nextSidebarMarked.keys()].some((existing) => existing !== target && existing.contains(target))) {
            for (const existing of nextSidebarMarked.keys()) {
              if (target !== existing && target.contains(existing)) nextSidebarMarked.delete(existing);
            }
            nextSidebarMarked.set(target, kind);
          }
        }
        for (const element of [...this.marked]) {
          if (sidebar.contains(element) && !nextSidebarMarked.has(element)) {
            element.removeAttribute('data-xplus-hidden');
            this.marked.delete(element);
          }
        }
        for (const [target, kind] of nextSidebarMarked) {
          target.setAttribute('data-xplus-hidden', kind);
          this.marked.add(target);
        }
      }
    }

    for (const element of [...this.marked]) {
      if (!element.isConnected) {
        element.removeAttribute('data-xplus-hidden');
        this.marked.delete(element);
      }
    }
    this.syncSidebarShells();
    this.report();
  }

  destroy(): void {
    this.clearAll();
    this.style.remove();
  }
}
