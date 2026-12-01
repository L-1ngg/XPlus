import { jsonBytes, SNAPSHOT_BUDGET } from '../shared/limits';
import { safeWebUrl } from '../shared/url';
import type { PageRoute, PostSnapshot } from '../shared/types';

export const POST_SELECTOR = 'article[data-testid="tweet"]';
export type CleanKind = 'promoted-post' | 'trends' | 'who-to-follow' | 'subscription';

function inQuote(element: Element, article: Element): boolean {
  const quote = element.closest('div[role="link"]');
  return !!quote && article.contains(quote);
}

function own(article: Element, selector: string): Element | null {
  return [...article.querySelectorAll(selector)].find((element) => !inQuote(element, article)) ?? null;
}

export function textOf(element: Element | null): string {
  if (!element) return '';
  const visit = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node instanceof HTMLImageElement) return node.alt;
    if (node instanceof HTMLBRElement) return '\n';
    return [...node.childNodes].map(visit).join('');
  };
  return visit(element).trim();
}

export function readIdentity(): { handle: string; displayName: string } | null {
  const account = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
  if (!account || account.closest('[hidden]')) return null;
  const matches = [...account.querySelectorAll('span')].map((element) => element.textContent?.trim() ?? '')
    .filter((text) => /^@[A-Za-z0-9_]{1,15}$/.test(text));
  const unique = [...new Set(matches.map((text) => text.slice(1).toLowerCase()))];
  if (unique.length !== 1) return null;
  const handle = unique[0]!;
  return { handle, displayName: textOf(account.querySelector('[dir="auto"]')) || handle };
}

function safePrefix(text: string, length: number): string {
  const prefix = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
}

export function readRoute(): PageRoute {
  const pathname = location.pathname.replace(/\/+$/, '') || '/';
  const detail = /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?$/.exec(pathname)
    ?? /^\/i\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?$/.exec(pathname);
  if (detail) return { kind: 'detail', key: `detail:${detail[1]}`, detailPostId: detail[1]!, feed: null };
  if (pathname === '/home') {
    const selected = document.querySelector('[data-testid="primaryColumn"] [role="tab"][aria-selected="true"]');
    const label = textOf(selected);
    const feed = /^(For you|为你推荐|为你推荐的内容|推荐|為你推薦|為你推薦的內容|推薦)$/.test(label) ? 'for-you'
      : /^(Following|正在关注|关注中|关注|正在跟隨|跟隨中|跟隨)$/.test(label) ? 'following' : null;
    return { kind: 'home', key: `home:${feed ?? 'unknown'}`, detailPostId: null, feed };
  }
  if (pathname === '/search') {
    return { kind: 'search', key: `search:${safePrefix(location.search, 2000)}`, detailPostId: null, feed: null };
  }
  if (/^\/[A-Za-z0-9_]{1,15}(?:\/(?:with_replies|media|highlights))?$/.test(pathname)
    && !/^\/(?:messages|notifications|explore|settings|compose|login|logout|signup|home|search|bookmarks|lists|communities|jobs|grok|premium|verified|tos|privacy|about|hashtag)(?:\/|$)/i.test(pathname)
    && !pathname.startsWith('/i/')) {
    return { kind: 'profile', key: `profile:${pathname.toLowerCase()}`, detailPostId: null, feed: null };
  }
  return { kind: 'unsupported', key: `unsupported:${safePrefix(pathname, 2000)}`, detailPostId: null, feed: null };
}

export function readPost(article: Element): PostSnapshot | null {
  if (!article.matches(POST_SELECTOR) || article.parentElement?.closest(POST_SELECTOR) || article.closest('[data-xplus-root]')) return null;
  const time = own(article, 'a[href*="/status/"] time');
  const link = time?.closest('a')?.getAttribute('href');
  const match = link && /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,30})(?:[/?#]|$)/.exec(link);
  if (!match) return null;
  const handle = match[1]!.toLowerCase();
  const postId = match[2]!;
  const nameBlock = own(article, '[data-testid="User-Name"]');
  const name = textOf(nameBlock?.firstElementChild ?? null) || handle;
  const content = own(article, '[data-testid="tweetText"]');
  const quoteRoot = [...article.querySelectorAll('div[role="link"]')]
    .find((element) => element.querySelector('[data-testid="tweetText"], [data-testid="User-Name"]'));
  let quote: PostSnapshot['quote'] = null;
  if (quoteRoot) {
    const quoteName = quoteRoot.querySelector('[data-testid="User-Name"]');
    const quoteLink = quoteRoot.querySelector('a[href*="/status/"]')?.getAttribute('href') ?? '';
    const quoteMatch = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(quoteLink);
    const quoteHandle = quoteMatch?.[1]?.toLowerCase()
      ?? /@([A-Za-z0-9_]{1,15})/.exec(textOf(quoteName))?.[1]?.toLowerCase() ?? null;
    quote = {
      postId: quoteMatch?.[2] ?? null,
      permalink: quoteMatch ? `https://x.com/${quoteMatch[1]}/status/${quoteMatch[2]}` : null,
      authorHandle: quoteHandle,
      authorName: textOf(quoteName?.firstElementChild ?? null).slice(0, 300) || null,
      text: textOf(quoteRoot.querySelector('[data-testid="tweetText"]')),
    };
  }
  const media: PostSnapshot['media'] = [];
  const mediaUrls = new Set<string>();
  for (const element of article.querySelectorAll('[data-testid="tweetPhoto"] img, video[poster], [data-testid="videoPlayer"] img, [data-testid="videoComponent"] img, [data-testid="card.wrapper"] img')) {
    if (inQuote(element, article) || media.length >= 16) continue;
    const value = element instanceof HTMLVideoElement ? element.poster
      : element instanceof HTMLImageElement ? element.currentSrc || element.src : null;
    const previewUrl = safeWebUrl(value);
    if (previewUrl && !mediaUrls.has(previewUrl) && previewUrl.length <= 4096) {
      mediaUrls.add(previewUrl);
      media.push({ kind: element instanceof HTMLVideoElement || element.closest('[data-testid="videoPlayer"],[data-testid="videoComponent"]') ? 'video' : 'image', previewUrl });
    }
  }
  const date = Date.parse(time?.getAttribute('datetime') ?? '');
  const avatar = own(article, '[data-testid="Tweet-User-Avatar"] img, [data-testid^="UserAvatar-Container"] img');
  const partial = !!own(article, '[data-testid="tweet-text-show-more-link"]')
    || [...article.querySelectorAll('button,[role="button"]')].some((element) => !inQuote(element, article) && /^(Show more|显示更多|展示更多|顯示更多)$/.test(textOf(element)));
  const snapshot: PostSnapshot = {
    postId,
    permalink: `https://x.com/${handle}/status/${postId}`,
    authorHandle: handle,
    authorName: safePrefix(name, 300),
    avatarUrl: avatar instanceof HTMLImageElement && avatar.src.length <= 4096 ? safeWebUrl(avatar.currentSrc || avatar.src) : null,
    text: textOf(content),
    textState: partial ? 'partial' : content ? 'full' : 'unknown',
    postedAt: Number.isFinite(date) ? date : null,
    media, quote, truncatedByLimit: false,
  };
  while (jsonBytes(snapshot) > SNAPSHOT_BUDGET) {
    snapshot.truncatedByLimit = true;
    snapshot.textState = 'partial';
    snapshot.text = safePrefix(snapshot.text, Math.floor(snapshot.text.length * 0.75));
    if (snapshot.quote) snapshot.quote.text = safePrefix(snapshot.quote.text, Math.floor(snapshot.quote.text.length * 0.75));
    if (!snapshot.text && !snapshot.quote?.text) snapshot.media.pop();
  }
  return snapshot;
}

export function findNativeTimeline(): HTMLElement | null {
  const primary = document.querySelector('[data-testid="primaryColumn"]');
  if (!primary) return null;
  return [...primary.querySelectorAll<HTMLElement>('[aria-label]')]
    .find((element) => /^(Timeline: Your Home Timeline|时间线：你的主页时间线|时间线: 你的主页时间线|时间线：主页时间线|時間軸：你的首頁時間軸|時間軸: 你的首頁時間軸|時間軸：首頁時間軸)$/.test(element.getAttribute('aria-label') ?? ''))
    ?? primary.querySelector(POST_SELECTOR)?.closest<HTMLElement>('[aria-label^="Timeline:"], [aria-label^="时间线"], [aria-label^="時間軸"]') ?? null;
}

export function findHomeMountPoint(): HTMLElement | null {
  if (readRoute().kind !== 'home' || readRoute().feed !== 'for-you') return null;
  return findNativeTimeline()?.parentElement
    ?? document.querySelector<HTMLElement>('[data-testid="primaryColumn"] section');
}

export function findNativeFeedRefresh(): HTMLAnchorElement | null {
  const home = document.querySelector<HTMLAnchorElement>('a[data-testid="AppTabBar_Home_Link"]');
  if (readRoute().key !== 'home:for-you' || !home?.isConnected || home.getAttribute('aria-disabled') === 'true') return null;
  const target = new URL(home.href, location.href);
  return target.origin === location.origin && target.pathname === '/home' ? home : null;
}

const SUBSCRIPTION_RE = /^(Subscribe to Premium|Upgrade to Premium.*|Get Verified|Try Premium|Verified Organizations|订阅\s*Premium|升级.*Premium|订阅高级会员|订阅服务|认证组织|訂閱\s*Premium|升級.*Premium|訂閱高級會員|訂閱服務|認證組織)$/i;
const WHO_TO_FOLLOW_RE = /^(Who to follow|You might like|Creators for you|推荐关注|你可能喜欢|值得关注的人|为你推荐的创作者|推薦跟隨|你可能喜歡|跟隨誰)$/i;
const TRENDS_LABEL_RE = /^(Timeline:\s*(?:Trending now|Explore)|Trending|当前趋势|趋势|趨勢|探索)$/i;
const TRENDS_HEADING_RE = /^(What’s happening|What's happening|Trending now|Trends for you|Today’s News|Today's News|Breaking News|Live on X|Explore|当前趋势|正在发生|有什么新鲜事|趋势|今日新闻|今日热点|正在直播|正在發生|流行趨勢|趨勢|有什麼新鮮事|今日新聞|今日熱點)$/i;

function isProtectedSidebarBranch(element: Element): boolean {
  return Boolean(
    element.matches('[data-xplus-root], nav, form[role="search"]')
    || element.querySelector('[data-xplus-root], nav, form[role="search"], input[data-testid="SearchBox_Search_Input"], input[type="radio"]'),
  );
}

export function resolveSidebarCardTarget(element: HTMLElement): HTMLElement {
  const sidebar = element.closest<HTMLElement>('[data-testid="sidebarColumn"]');
  if (!sidebar) return element;
  let current = element;
  while (current.parentElement && current.parentElement !== sidebar) {
    const parent = current.parentElement;
    if (isProtectedSidebarBranch(parent)) break;
    const siblings = [...parent.children].filter((child) => child !== current);
    const hasOtherModule = siblings.some((sibling) =>
      (sibling.textContent?.trim().length ?? 0) > 0
      || Boolean(sibling.querySelector('aside, section, nav, form, input, a, button, img, video, [data-xplus-root]')),
    );
    if (hasOtherModule) break;
    current = parent;
  }
  return current;
}

export function findSidebarSlots(scope: ParentNode): HTMLElement[] {
  const sidebar = scope instanceof HTMLElement && scope.matches('[data-testid="sidebarColumn"]')
    ? scope
    : scope.querySelector<HTMLElement>('[data-testid="sidebarColumn"]')
      ?? (scope instanceof Element ? scope.closest<HTMLElement>('[data-testid="sidebarColumn"]') : null);
  if (!sidebar) return [];

  const stacks = new Set<HTMLElement>();
  for (const landmark of sidebar.querySelectorAll<HTMLElement>(
    'nav, aside, section, [role="complementary"], [data-testid="news_sidebar"], [data-testid*="upsell" i]',
  )) {
    if (landmark.closest('[data-xplus-root], form[role="search"]')) continue;
    let slot = landmark;
    while (slot.parentElement && slot.parentElement !== sidebar && slot.parentElement.children.length === 1) {
      slot = slot.parentElement;
    }
    if (slot.parentElement && slot.parentElement !== sidebar) {
      stacks.add(slot.parentElement);
    }
  }

  let top: HTMLElement = sidebar;
  while (top.children.length === 1 && top.firstElementChild instanceof HTMLElement) {
    top = top.firstElementChild;
  }
  if (top !== sidebar && top.children.length > 1) {
    stacks.add(top);
    for (const child of top.children) {
      if (!(child instanceof HTMLElement) || child.querySelector('form[role="search"], input[data-testid="SearchBox_Search_Input"]')) continue;
      if (child.querySelector('nav')) {
        let inner = child;
        while (inner.children.length === 1 && inner.firstElementChild instanceof HTMLElement) {
          inner = inner.firstElementChild;
        }
        if (inner.children.length > 1) stacks.add(inner);
      }
    }
  }

  const raw: HTMLElement[] = [];
  for (const stack of stacks) {
    for (const child of stack.children) {
      if (!(child instanceof HTMLElement) || isProtectedSidebarBranch(child)) continue;
      raw.push(child);
    }
  }
  return raw.filter((item, index) =>
    raw.indexOf(item) === index && !raw.some((other) => other !== item && other.contains(item)),
  );
}

function hasSidebarDismissButton(element: Element): boolean {
  if (element.querySelector(
    '[data-testid*="dismiss" i], button[aria-label*="Dismiss" i], [role="button"][aria-label*="Dismiss" i], button[aria-label*="Close" i], [role="button"][aria-label*="Close" i], button[aria-label*="关闭"], [role="button"][aria-label*="关闭"], button[aria-label*="關閉"], [role="button"][aria-label*="關閉"], button[aria-label*="忽略"], [role="button"][aria-label*="忽略"], button[aria-label*="不感兴趣"], [role="button"][aria-label*="不感兴趣"], button[aria-label*="不感興趣"], [role="button"][aria-label*="不感興趣"]',
  )) return true;
  return [...element.querySelectorAll('button svg path, [role="button"] svg path')]
    .some((path) => {
      const d = path.getAttribute('d') ?? '';
      return d.startsWith('M10.59 12') || d.startsWith('M10.586 12') || d.includes('4.54 5.96') || d.startsWith('M18 6L6 18');
    });
}

export function classifyCleanable(element: Element): CleanKind | null {
  if (element.closest('[data-xplus-root]')) return null;
  if (element.matches(POST_SELECTOR)) {
    if (element.closest('[data-testid="placementTracking"]') || element.querySelector('[data-testid="placementTracking"], [data-testid="promotedIndicator"]')) return 'promoted-post';
    const explicit = [...element.querySelectorAll('span')]
      .some((node) => /^(Ad|Promoted|推广|广告|推廣|廣告)$/.test(node.textContent?.trim() ?? '')
        && !node.closest('[data-testid="tweetText"], [data-testid="User-Name"], div[role="link"]'));
    return explicit ? 'promoted-post' : null;
  }
  if (!element.closest('[data-testid="sidebarColumn"]') || isProtectedSidebarBranch(element)) return null;

  const labels = [
    element.getAttribute('aria-label') ?? '',
    ...[...element.querySelectorAll('[aria-label]')].map((node) => node.getAttribute('aria-label') ?? ''),
  ].map((text) => text.trim()).filter(Boolean);
  const headings = [
    ...(element.matches('h1, h2, [role="heading"]') ? [element] : []),
    ...element.querySelectorAll('h1, h2, [role="heading"]'),
  ].map((node) => textOf(node)).filter(Boolean);
  const spans = [...element.querySelectorAll('span')]
    .map((node) => node.textContent?.trim() ?? '')
    .filter((text) => text.length > 0 && text.length <= 40);

  if (
    labels.some((label) => SUBSCRIPTION_RE.test(label))
    || headings.some((heading) => SUBSCRIPTION_RE.test(heading))
    || spans.some((text) => SUBSCRIPTION_RE.test(text))
    || element.matches('[data-testid*="upsell" i]')
    || Boolean(element.querySelector('[data-testid="super-upsell-UpsellCardRenderProperties"], [data-testid*="upsell" i], a[href^="/i/premium_sign_up"], a[href^="/i/verified-orgs-signup"]'))
  ) return 'subscription';

  if (
    labels.some((label) => WHO_TO_FOLLOW_RE.test(label))
    || headings.some((heading) => WHO_TO_FOLLOW_RE.test(heading))
    || spans.some((text) => WHO_TO_FOLLOW_RE.test(text))
  ) return 'who-to-follow';

  if (
    element.matches('[data-testid="news_sidebar"]')
    || Boolean(element.querySelector('[data-testid="trend"], [data-testid="news_sidebar"], a[href^="/i/events/"]'))
    || labels.some((label) => TRENDS_LABEL_RE.test(label))
    || headings.some((heading) => TRENDS_HEADING_RE.test(heading))
    || spans.some((text) => TRENDS_HEADING_RE.test(text))
  ) return 'trends';

  // 右侧栏可关闭的新闻/赛事比分动态卡片（如 Today's News、NFL、NBA 等，即使标题仅为普通 span/div），排除含用户列表或媒体相册的上下文卡片
  if (
    (element.textContent?.trim().length ?? 0) > 0
    && !element.querySelector('[data-testid="UserCell"], [data-testid="tweetPhoto"]')
    && hasSidebarDismissButton(element)
  ) return 'trends';

  return null;
}

export function isVisible(article: Element, threshold = true, requireForeground = true): boolean {
  if (!article.isConnected || article.closest('[data-xplus-hidden],[hidden]') || requireForeground && document.visibilityState !== 'visible') return false;
  const style = getComputedStyle(article);
  if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
  const rect = article.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.left >= innerWidth) return false;
  const visibleHeight = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
  return visibleHeight >= (threshold ? Math.min(rect.height * 0.5, innerHeight * 0.4) : 1);
}
