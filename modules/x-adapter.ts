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

export function classifyCleanable(element: Element): CleanKind | null {
  if (element.closest('[data-xplus-root]')) return null;
  if (element.matches(POST_SELECTOR)) {
    if (element.querySelector('[data-testid="placementTracking"], [data-testid="promotedIndicator"]')) return 'promoted-post';
    const explicit = [...element.querySelectorAll('span')]
      .some((node) => /^(Ad|Promoted|推广|广告|推廣|廣告)$/.test(node.textContent?.trim() ?? '')
        && !node.closest('[data-testid="tweetText"], [data-testid="User-Name"], div[role="link"]'));
    return explicit ? 'promoted-post' : null;
  }
  if (!element.closest('[data-testid="sidebarColumn"]')) return null;
  const label = element.getAttribute('aria-label') ?? '';
  if (/^(Who to follow|推荐关注|值得关注的人|推薦跟隨|跟隨誰)$/.test(label) && element.matches('aside,[role="complementary"]')) return 'who-to-follow';
  if (/^(Subscribe to Premium|订阅 Premium|订阅高级会员|订阅服务|訂閱 Premium|訂閱高級會員|訂閱服務)$/.test(label) && element.matches('aside,[role="complementary"]')) return 'subscription';
  if (element.matches('section') && !element.querySelector('form[role="search"], input[data-testid="SearchBox_Search_Input"], aside')
    && [...element.querySelectorAll('h1,h2')].some((heading) => /^(What’s happening|What's happening|Trending now|当前趋势|正在发生|有什么新鲜事|趋势|正在發生|流行趨勢|趨勢|有什麼新鮮事)$/.test(textOf(heading)))) return 'trends';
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
