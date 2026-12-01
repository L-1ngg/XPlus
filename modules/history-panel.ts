import sharedCss from './ui.css?inline';
import { errorMessage } from '../shared/errors';
import { PAGE_SIZE } from '../shared/limits';
import { rpc } from '../shared/messages';
import type { AccountKey, HistoryQuery, HistoryRecord } from '../shared/types';
import { safeWebUrl } from '../shared/url';
import { createPostCard, element } from './ui';
import { textOf } from './x-adapter';

const RECENT_LIMIT = 5;
const CLOCK_ICON = 'M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 2a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15Zm-1 2.75v5.16l3.86 2.32 1.03-1.72L13 11.28V7.25h-2Z';
const GEAR_ICON = 'M10.26 5.01L10.68 2.59L13.32 2.59L13.74 5.01L15.71 5.83L17.72 4.41L19.59 6.28L18.17 8.29L18.99 10.26L21.41 10.68L21.41 13.32L18.99 13.74L18.17 15.71L19.59 17.72L17.72 19.59L15.71 18.17L13.74 18.99L13.32 21.41L10.68 21.41L10.26 18.99L8.29 18.17L6.28 19.59L4.41 17.72L5.83 15.71L5.01 13.74L2.59 13.32L2.59 10.68L5.01 10.26L5.83 8.29L4.41 6.28L6.28 4.41L8.29 5.83ZM15 12a3 3 0 1 1-6 0a3 3 0 0 1 6 0Z';
const LOCAL_CSS = `
  :host{display:block}
  .xplus-app{background:transparent}
  .xplus-post-card{font-family:inherit}
  .xplus-app .side-card{border:1px solid var(--xp-line);border-radius:16px;margin-bottom:16px;overflow:hidden}
  .xplus-app .side-title{font-size:20px;font-weight:800;line-height:24px;padding:12px 16px}
  .xplus-app .side-row{display:block;padding:10px 16px;color:inherit;text-decoration:none}
  .xplus-app .side-row:hover,.xplus-app .side-more:hover{background:var(--xp-surface)}
  .xplus-app .side-meta{display:block;font-size:13px;color:var(--xp-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .xplus-app .side-meta strong{color:var(--xp-text)}
  .xplus-app .side-text{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:20px}
  .xplus-app .side-more{display:block;width:100%;padding:14px 16px;border:0;background:transparent;color:var(--xp-accent);text-align:left}
  .xplus-app .panel-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:12px 16px;border-bottom:1px solid var(--xp-line)}
  .xplus-app .icon-button{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;margin:-6px -8px -6px 0;border:0;border-radius:50%;background:transparent;color:var(--xp-text);transition:background 120ms}
  .xplus-app .icon-button:hover{background:color-mix(in srgb,var(--xp-text) 10%,transparent)}
  .xplus-app .icon-button svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round}
  .xplus-app .panel-item{padding:14px 16px;border-bottom:1px solid var(--xp-line)}
  .xplus-app .panel-foot{display:flex;justify-content:center;padding:20px 16px 40px}
  .xplus-app .panel-empty{padding:48px 24px;text-align:center}
`;
// X 的主题与系统深浅色无关，按 body 背景色选配色；文字颜色在原站由各元素的类决定，读 body 的 color 不可靠
const PALETTES = {
  light: ['#0f1419', '#536471', '#eff3f4', '#f7f9f9', '#b42335', '#fff0f2'],
  dim: ['#f7f9f9', '#8b98a5', '#38444d', '#1e2732', '#ff8b9a', '#30151c'],
  dark: ['#e7e9ea', '#71767b', '#2f3336', '#16181c', '#ff8b9a', '#30151c'],
} as const;

// 作用在 .xplus-app 元素上：ui.css 在它自身声明了变量，只有行内样式能盖过
function applyTheme(host: HTMLElement): void {
  const color = getComputedStyle(document.body).backgroundColor;
  if (host.dataset.theme === color) return;
  host.dataset.theme = color;
  host.style.fontFamily = getComputedStyle(document.querySelector('[data-testid="primaryColumn"]') ?? document.body).fontFamily;
  const parts = (color.match(/[\d.]+/g) ?? []).map(Number);
  const [red = 255, green = 255, blue = 255] = parts.length === 4 && parts[3] === 0 ? [] : parts;
  const kind = red * 0.299 + green * 0.587 + blue * 0.114 > 140 ? 'light' : blue > red + 8 ? 'dim' : 'dark';
  const [text, muted, line, surface, danger, dangerSoft] = PALETTES[kind];
  const values = { bg: `rgb(${red},${green},${blue})`, control: `rgb(${red},${green},${blue})`, text, muted, line, surface, danger, 'danger-soft': dangerSoft, accent: '#1d9bf0', focus: '#1d9bf0' };
  for (const [name, value] of Object.entries(values)) host.style.setProperty(`--xp-${name}`, value);
  host.style.colorScheme = kind === 'light' ? 'light' : 'dark';
}

function shadowHost(kind: string): { host: HTMLDivElement; body: HTMLDivElement } {
  const host = document.createElement('div');
  host.dataset.xplusRoot = kind;
  // closed：页面自己的脚本不能直接遍历到历史内容
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = sharedCss + LOCAL_CSS;
  const body = element('div', 'xplus-app');
  root.append(style, body);
  for (const event of ['keydown', 'keypress', 'keyup']) host.addEventListener(event, (input) => input.stopPropagation());
  return { host, body };
}

function ago(timestamp: number): string {
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

export class HistoryPanel {
  private account: AccountKey | null = null;
  private generation = 0;
  private recent: HistoryRecord[] = [];
  private recentStale = true;
  private recentLoading = false;
  private cardDirty = false;
  private card: { host: HTMLDivElement; body: HTMLDivElement } | null = null;
  private tabs: { list: Element; on: HTMLElement; off: HTMLElement; style: HTMLStyleElement; onNativeClick: (event: Event) => void } | null = null;
  private panel: { host: HTMLDivElement; body: HTMLDivElement; list: HTMLDivElement; rendered: number } | null = null;
  private hidden = new Set<Element>();
  private active = false;
  private pendingOpen: ReturnType<typeof setTimeout> | undefined;
  private records: HistoryRecord[] = [];
  private cursor: HistoryQuery['before'] | null = null;
  private total = 0;
  private pageLoading = false;
  private pageError = '';

  constructor(private preserveCurrentPage: () => boolean = () => false) {}

  sync(account: AccountKey | null, enabled: boolean): void {
    if (!enabled) {
      this.destroy();
      return;
    }
    // 账号暂时读不到（原站重绘）时保持现状，换成另一个账号才清空
    if (!account) return;
    if (account !== this.account) {
      this.destroy();
      this.account = account;
    }
    this.syncCard();
    this.syncTabs();
  }

  refresh(): void {
    this.recentStale = true;
    if (this.account) this.syncCard();
  }

  destroy(): void {
    this.generation++;
    this.unmountTabs();
    this.card?.host.remove();
    this.card = null;
    this.panel = null;
    clearTimeout(this.pendingOpen);
    this.pendingOpen = undefined;
    this.account = null;
    this.recent = [];
    this.recentStale = true;
    this.recentLoading = false;
    this.records = [];
    this.cursor = null;
    this.total = 0;
    this.pageLoading = false;
    this.pageError = '';
  }

  private openPage(): void {
    if (this.account) void rpc('OPEN_PAGE', { page: 'history', accountKey: this.account }).catch(() => undefined);
  }

  private async loadRecent(): Promise<void> {
    const account = this.account;
    const generation = this.generation;
    if (!account) return;
    this.recentStale = false;
    this.recentLoading = true;
    try {
      const result = await rpc('HISTORY_RECENT', { accountKey: account, limit: RECENT_LIMIT });
      if (generation !== this.generation) return;
      this.recent = result.records;
      this.cardDirty = true;
    } catch {
      // 读取失败时保留上次的列表
    } finally {
      if (generation === this.generation) {
        this.recentLoading = false;
        this.syncCard();
      }
    }
  }

  private syncCard(): void {
    if (this.recentStale && !this.recentLoading) void this.loadRecent();
    // 取侧栏第一张原生卡片所在的那一格，把卡片插在它前面（搜索框之后）
    const sidebar = document.querySelector('[data-testid="sidebarColumn"]');
    let anchor: Element | null = [...sidebar?.querySelectorAll(':is(aside, section, [data-testid="news_sidebar"], nav)') ?? []]
      .find((item) => !item.querySelector('form[role="search"], input[data-testid="SearchBox_Search_Input"]')) ?? null;
    while (anchor && anchor.parentElement !== sidebar && anchor.parentElement!.children.length === 1) anchor = anchor.parentElement;
    if (!anchor || !this.recent.length) {
      this.card?.host.remove();
      return;
    }
    if (!this.card) {
      this.card = shadowHost('history-card');
      this.cardDirty = true;
    }
    if (this.card.host.nextElementSibling !== anchor) anchor.before(this.card.host);
    applyTheme(this.card.body);
    if (!this.cardDirty) return;
    this.cardDirty = false;
    const box = element('section', 'side-card');
    box.setAttribute('aria-label', '最近浏览');
    box.append(element('h2', 'side-title', '最近浏览'));
    for (const record of this.recent) {
      const url = safeWebUrl(record.snapshot.permalink);
      if (!url) continue;
      const row = element('a', 'side-row');
      row.href = url;
      // 新标签页打开：同页整页跳转会清掉推荐回溯缓存的批次
      row.target = '_blank';
      row.rel = 'noopener noreferrer';
      const meta = element('span', 'side-meta');
      meta.append(element('strong', '', record.snapshot.authorName || record.snapshot.authorHandle),
        ` @${record.snapshot.authorHandle} · ${ago(record.lastSeenAt)}`);
      row.append(meta, element('span', 'side-text', record.snapshot.text || (record.snapshot.media.length ? '[媒体]' : '（无正文）')));
      box.append(row);
    }
    const more = element('button', 'side-more', '查看全部');
    more.type = 'button';
    more.addEventListener('click', () => this.openFull());
    box.append(more);
    this.card.body.replaceChildren(box);
  }

  private openFull(): void {
    if (this.tabs) {
      this.activate();
      return;
    }
    // 在“为你推荐”开启回溯时，同页跳转会清掉推荐回溯缓存的批次，直接在新标签页打开完整历史页
    if (this.preserveCurrentPage()) {
      this.openPage();
      return;
    }
    const link = [...document.querySelectorAll<HTMLElement>('nav[aria-label="Primary"] a, nav[aria-label="主要"] a')]
      .find((item) => item.getAttribute('href') === '/i/bookmarks' || /^(History|历史记录|历史|歷史記錄|歷史|Bookmarks|书签|書籤)$/.test(textOf(item)));
    if (!link) {
      this.openPage();
      return;
    }
    // 标签出现后由 syncTabs 接手；原站页面没有按预期出现时退回独立历史页
    clearTimeout(this.pendingOpen);
    this.pendingOpen = setTimeout(() => {
      this.pendingOpen = undefined;
      this.openPage();
    }, 1500);
    link.click();
  }

  private syncTabs(): void {
    const list = document.querySelector('[data-testid="primaryColumn"] [role="tablist"]');
    const native = list ? [...list.querySelectorAll<HTMLElement>('[role="tab"]:not([data-xplus-tab])')] : [];
    const likes = native.find((tab) => /^(Likes|喜欢|喜欢的内容|喜歡|喜歡的內容)$/.test(textOf(tab)));
    const unselected = native.find((tab) => tab.getAttribute('aria-selected') !== 'true');
    if (!list || !likes || !unselected || !native.some((tab) => /^(Bookmarks|书签|書籤)$/.test(textOf(tab)))) {
      this.unmountTabs();
      return;
    }
    if (this.tabs?.list !== list || !this.tabs.off.isConnected || !this.tabs.on.isConnected) {
      this.unmountTabs();
      const top = (tab: Element): HTMLElement => {
        let node = tab;
        while (node.parentElement !== list) node = node.parentElement!;
        return node as HTMLElement;
      };
      // 直接复制原生标签（选中、未选中各一份）来得到与原站一致的外观，不猜它的内部结构
      const make = (source: HTMLElement, on: boolean): HTMLElement => {
        const copy = top(source).cloneNode(true) as HTMLElement;
        copy.dataset.xplusRoot = 'history-tab';
        for (const node of [copy, ...copy.querySelectorAll('*')]) {
          for (const name of ['id', 'data-testid', 'aria-controls', 'href']) node.removeAttribute(name);
        }
        const tab = copy.matches('[role="tab"]') ? copy : copy.querySelector<HTMLElement>('[role="tab"]')!;
        tab.dataset.xplusTab = '';
        tab.tabIndex = 0;
        tab.setAttribute('aria-selected', String(on));
        const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
        let labelled = false;
        while (walker.nextNode()) {
          if (!walker.currentNode.textContent?.trim()) continue;
          walker.currentNode.textContent = labelled ? '' : '浏览历史';
          labelled = true;
        }
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', CLOCK_ICON);
        path.setAttribute('fill', 'currentColor');
        copy.querySelector('svg')?.replaceChildren(path);
        const press = (event: Event) => {
          if (event instanceof KeyboardEvent && !['Enter', ' '].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          if (on) window.scrollTo(0, 0);
          else this.activate();
        };
        copy.addEventListener('click', press);
        copy.addEventListener('keydown', press);
        return copy;
      };
      const selected = native.find((tab) => tab.getAttribute('aria-selected') === 'true');
      const off = make(unselected, false);
      const on = make(selected ?? unselected, true);
      if (!selected) on.style.fontWeight = '700';
      on.style.display = 'none';
      const texts = document.createTreeWalker(unselected, NodeFilter.SHOW_TEXT);
      let label: Element = unselected;
      while (texts.nextNode()) if (texts.currentNode.textContent?.trim()) { label = texts.currentNode.parentElement ?? unselected; break; }
      const style = document.createElement('style');
      style.dataset.xplusRoot = 'history-tab-style';
      style.textContent = `
        [data-xplus-tab]{cursor:pointer}
        [data-xplus-history-hidden]{position:absolute!important;left:0!important;right:0!important;visibility:hidden!important;pointer-events:none!important;height:0!important;overflow:hidden!important}
        [data-xplus-history-active] [role="tab"][aria-selected="true"]:not([data-xplus-tab]) *{color:${getComputedStyle(label).color}!important;font-weight:500!important}
        [data-xplus-history-active] [role="tab"][aria-selected="true"]:not([data-xplus-tab]) div:empty{visibility:hidden!important}
      `;
      document.documentElement.append(style);
      top(native[0]!).before(off, on);
      const onNativeClick = (event: Event) => {
        if (event.target instanceof Element && !event.target.closest('[data-xplus-root]') && event.target.closest('[role="tab"]')) this.deactivate();
      };
      list.addEventListener('click', onNativeClick, true);
      this.tabs = { list, on, off, style, onNativeClick };
    }
    if (this.pendingOpen !== undefined) {
      clearTimeout(this.pendingOpen);
      this.pendingOpen = undefined;
      this.activate();
    }
    if (this.active) this.hideNative();
  }

  private unmountTabs(): void {
    this.deactivate();
    if (!this.tabs) return;
    this.tabs.list.removeEventListener('click', this.tabs.onNativeClick, true);
    this.tabs.on.remove();
    this.tabs.off.remove();
    this.tabs.style.remove();
    this.tabs = null;
  }

  private activate(): void {
    if (!this.tabs || this.active) return;
    this.active = true;
    this.hideNative();
    if (!this.panel?.host.isConnected) {
      // 没找到标签下方的内容区，不硬改页面
      this.deactivate();
      this.openPage();
      return;
    }
    this.tabs.on.style.display = '';
    this.tabs.off.style.display = 'none';
    this.tabs.list.setAttribute('data-xplus-history-active', '');
    window.scrollTo(0, 0);
    void this.loadPage(false);
  }

  private deactivate(): void {
    if (!this.active) return;
    this.active = false;
    for (const node of this.hidden) node.removeAttribute('data-xplus-history-hidden');
    this.hidden.clear();
    this.panel?.host.remove();
    if (!this.tabs) return;
    this.tabs.on.style.display = 'none';
    this.tabs.off.style.display = '';
    this.tabs.list.removeAttribute('data-xplus-history-active');
  }

  // 隐藏标签栏之后的全部原生内容（逐层向上，直到主栏），面板放在最外一层，避免落进吸顶的标题栏里。
  // 隐藏方式与推荐回看一致：原生列表仍可测量，X 的虚拟列表不会把高度量成 0 后连续加载下一页
  private hideNative(): void {
    const primary = this.tabs?.list.closest('[data-testid="primaryColumn"]');
    if (!this.tabs || !primary) return;
    if (!this.panel) {
      const { host, body } = shadowHost('history-panel');
      this.panel = { host, body, list: element('div'), rendered: 0 };
    }
    let outer: Element | null = null;
    for (let node: Element = this.tabs.list; node !== primary && node.parentElement; node = node.parentElement) {
      for (let next = node.nextElementSibling; next; next = next.nextElementSibling) {
        outer = node;
        if (next === this.panel.host) continue;
        next.setAttribute('data-xplus-history-hidden', '');
        this.hidden.add(next);
      }
    }
    if (outer && this.panel.host.previousElementSibling !== outer) outer.after(this.panel.host);
    applyTheme(this.panel.body);
  }

  private async loadPage(append: boolean): Promise<void> {
    const account = this.account;
    if (!account || this.pageLoading || append && !this.cursor) return;
    const generation = this.generation;
    this.pageLoading = true;
    this.pageError = '';
    this.renderPanel();
    try {
      const result = await rpc('HISTORY_RECENT', {
        accountKey: account, limit: PAGE_SIZE, ...(append && this.cursor ? { before: this.cursor } : {}),
      });
      if (generation !== this.generation) return;
      if (!append && this.panel) {
        this.panel.list.replaceChildren();
        this.panel.rendered = 0;
      }
      this.records = append ? [...this.records, ...result.records] : result.records;
      this.cursor = result.nextCursor;
      this.total = result.total;
    } catch (error) {
      if (generation === this.generation) this.pageError = errorMessage(error);
    } finally {
      if (generation === this.generation) {
        this.pageLoading = false;
        this.renderPanel();
      }
    }
  }

  private renderPanel(): void {
    const panel = this.panel;
    if (!panel) return;
    for (const record of this.records.slice(panel.rendered)) {
      const item = element('div', 'panel-item');
      item.append(createPostCard(record.snapshot, record.lastSeenAt));
      panel.list.append(item);
    }
    panel.rendered = this.records.length;
    const head = element('div', 'panel-head');
    const manage = element('button', 'icon-button');
    manage.type = 'button';
    manage.title = '搜索、删除与导出';
    manage.setAttribute('aria-label', '管理浏览历史：搜索、删除与导出');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const gear = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    gear.setAttribute('d', GEAR_ICON);
    svg.append(gear);
    manage.append(svg);
    manage.addEventListener('click', () => this.openPage());
    head.append(element('span', 'hint', this.pageLoading && !this.records.length ? '正在读取浏览历史…'
      : `已加载 ${this.records.length} / ${this.total.toLocaleString('zh-CN')} 条`), manage);
    const parts: HTMLElement[] = [head];
    if (this.pageError) {
      const notice = element('p', 'notice', `无法读取浏览历史：${this.pageError}`);
      notice.dataset.tone = 'error';
      notice.style.marginInline = '16px';
      parts.push(notice);
    }
    parts.push(panel.list);
    if (!this.records.length && !this.pageLoading && !this.pageError) {
      const empty = element('div', 'panel-empty');
      empty.append(element('h2', '', '还没有浏览历史'), element('p', 'muted', '默认只记录打开过详情的推文，可在 XPlus 设置里改为记录所有看到的推文。'));
      parts.push(empty);
    }
    if (this.cursor || this.pageError && this.records.length) {
      const foot = element('div', 'panel-foot');
      const more = element('button', 'button', this.pageLoading ? '正在加载…' : `加载更多（${PAGE_SIZE} 条）`);
      more.type = 'button';
      more.disabled = this.pageLoading;
      more.addEventListener('click', () => void this.loadPage(true));
      foot.append(more);
      parts.push(foot);
    }
    panel.body.replaceChildren(...parts);
  }
}
