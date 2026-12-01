import { defineContentScript } from 'wxt/utils/define-content-script';
import { cleanShareUrl, statusId } from '../shared/url';
import { SHARE_CHANNEL } from '../modules/share-bridge';

export default defineContentScript({
  matches: ['https://x.com/*', 'https://twitter.com/*'],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,
  main() {
    const marker = Symbol.for('xplus.clipboard.v1');
    const global = window as unknown as Record<symbol, unknown>;
    if (global[marker]) return;
    global[marker] = true;
    let token = '';
    let leaseUntil = 0;
    let enabled = false;
    let menuPostId: string | null = null;
    let shareButton: Element | null = null;
    let menu: Element | null = null;
    let menuDeadline = 0;
    let existingMenus = new Set<Element>();
    let armed: { postId: string; expiresAt: number } | null = null;
    let copyActivationActive = false;
    const active = () => enabled && Date.now() < leaseUntil;
    const report = (type: string, extra: Record<string, unknown> = {}) => {
      if (token) window.postMessage({ channel: SHARE_CHANNEL, version: 1, token, type, ...extra }, location.origin);
    };
    const reset = () => {
      menuPostId = null;
      shareButton = null;
      menu = null;
      armed = null;
      copyActivationActive = false;
      existingMenus.clear();
    };
    const transform = (value: unknown, path: string): unknown => {
      if (!active() || !armed || Date.now() > armed.expiresAt) return value;
      const original = value;
      const transformed = cleanShareUrl(value, armed.postId);
      if (typeof value === 'string' && typeof transformed === 'string') {
        const matches = statusId(value) === armed.postId;
        if (matches) {
          armed = null;
          if (transformed !== original) report('matched', { path });
        }
      }
      return transformed;
    };
    let wrapped = false;
    try {
      const clipboard = navigator.clipboard;
      const original = clipboard?.writeText;
      if (typeof original === 'function' && Function.prototype.toString.call(original).includes('[native code]')) {
        const wrapper = function (this: Clipboard, value: string): Promise<void> {
          return Reflect.apply(original, this, [transform(value, 'writeText')]);
        };
        Object.defineProperty(clipboard, 'writeText', { configurable: true, writable: true, value: wrapper });
        wrapped = clipboard.writeText === wrapper;
      }
    } catch {
      report('error');
    }
    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window || event.origin !== location.origin || !event.data || typeof event.data !== 'object') return;
      const data = event.data as Record<string, unknown>;
      if (data.channel !== SHARE_CHANNEL || data.version !== 1 || typeof data.token !== 'string' || data.token.length > 100) return;
      if (data.type === 'control' && typeof data.enabled === 'boolean') {
        token = data.token;
        enabled = data.enabled;
        leaseUntil = Date.now() + 10_000;
        if (!enabled) reset();
        report('health', { available: wrapped || typeof document.execCommand === 'function' });
      } else if (data.type === 'reset' && token === data.token) reset();
    });
    const activate = (event: Event) => {
      if (!event.isTrusted || !active() || !(event.target instanceof Element)) return;
      if (event instanceof KeyboardEvent && !['Enter', ' '].includes(event.key)) return;
      const target = event.target;
      const copyItemPattern = /^(Copy link|复制链接|复制帖子链接|复制推文链接|複製連結|複製貼文連結|複製推文連結)$/;
      const button = target.closest('button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"]');
      const label = button?.getAttribute('aria-label') ?? '';
      const article = button?.closest('article[data-testid="tweet"]');
      if (button && article && /^(Share post|Share|分享帖子|分享推文|分享|分享貼文)$/.test(label)) {
        const time = [...article.querySelectorAll('a[href*="/status/"] time')]
          .find((element) => !element.closest('div[role="link"]'));
        const id = /\/status\/(\d+)/.exec(time?.closest('a')?.getAttribute('href') ?? '')?.[1];
        reset();
        if (id) {
          menuPostId = id;
          shareButton = button;
          menuDeadline = Date.now() + 30_000;
          existingMenus = new Set(document.querySelectorAll('[role="menu"]'));
        }
        return;
      }
      const menuItem = target.closest('[role="menuitem"]');
      const currentMenu = menuItem?.closest('[role="menu"]');
      if (menuItem && currentMenu && menuPostId && shareButton?.isConnected && Date.now() <= menuDeadline
        && menu === currentMenu
        && copyItemPattern.test(menuItem.textContent?.trim() ?? '')) {
        menu = currentMenu;
        armed = { postId: menuPostId, expiresAt: Date.now() + 1000 };
        copyActivationActive = true;
        setTimeout(() => { copyActivationActive = false; }, 0);
        return;
      }
      reset();
    };
    document.addEventListener('click', activate, true);
    new MutationObserver(() => {
      if (!menuPostId) return;
      if (!active() || Date.now() > menuDeadline || !shareButton?.isConnected || menu && !menu.isConnected) {
        reset();
        return;
      }
      if (menu) return;
      const menus = [...document.querySelectorAll('[role="menu"]')].filter((candidate) => !existingMenus.has(candidate)
        && [...candidate.querySelectorAll('[role="menuitem"]')].some((item) => /^(Copy link|复制链接|复制帖子链接|复制推文链接|複製連結|複製貼文連結|複製推文連結)$/.test(item.textContent?.trim() ?? '')));
      if (menus.length === 1) menu = menus[0]!;
      else if (menus.length > 1) reset();
    }).observe(document, { subtree: true, childList: true });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' || (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') reset();
      else activate(event);
    }, true);
    window.addEventListener('copy', (event: ClipboardEvent) => {
      if (!copyActivationActive) { armed = null; return; }
      if (!active() || !armed || !event.clipboardData || !event.isTrusted) return;
      const selected = window.getSelection()?.toString();
      const plain = event.clipboardData.getData('text/plain') || selected;
      if (!plain) return;
      const result = transform(plain, 'copy');
      if (typeof result === 'string' && result !== plain) {
        event.clipboardData.setData('text/plain', result);
        event.preventDefault();
      }
    });
    window.addEventListener('popstate', reset);
    window.addEventListener('pagehide', reset);
  },
});
