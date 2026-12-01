import { browser } from 'wxt/browser';
import { AppError, errorMessage } from '../shared/errors';
import { rpc } from '../shared/messages';
import type { AccountKey, PostSnapshot, Settings, SettingsState } from '../shared/types';
import { safeWebUrl } from '../shared/url';

export function element<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  className = '',
  text?: string,
): HTMLElementTagNameMap[Tag] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function requiredElement<Node extends HTMLElement = HTMLElement>(id: string): Node {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少界面元素：${id}`);
  return node as Node;
}

export function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return '时间未知';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).format(date);
}

export function formatBytes(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (safeBytes < 1024) return `${Math.round(safeBytes)} B`;
  if (safeBytes < 1024 * 1024) return `${(safeBytes / 1024).toFixed(1)} KiB`;
  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function accountLabel(accountKey: AccountKey): string {
  return `@${accountKey.slice('handle:'.length)}`;
}

export function setNotice(
  node: HTMLElement,
  message: string,
  tone: 'info' | 'success' | 'error' = 'info',
): void {
  node.textContent = message;
  node.dataset.tone = tone;
  node.hidden = !message;
}

function webLink(label: string, url: string | null, className: string): HTMLElement {
  const safeUrl = safeWebUrl(url);
  if (!safeUrl) return element('span', className, `${label}（链接不可用）`);
  const link = element('a', className, label);
  link.href = safeUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.referrerPolicy = 'no-referrer';
  return link;
}

export function createPostCard(snapshot: PostSnapshot, seenAt?: number): HTMLElement {
  const card = element('article', 'xplus-post-card');
  const displayName = snapshot.authorName || snapshot.authorHandle || '未知作者';
  card.setAttribute('aria-label', `${displayName}的推文快照`);

  const header = element('header', 'xplus-post-header');
  const avatar = element('span', 'xplus-post-avatar', Array.from(displayName)[0] ?? '?');
  avatar.setAttribute('aria-hidden', 'true');
  const avatarUrl = safeWebUrl(snapshot.avatarUrl);
  if (avatarUrl) {
    const image = element('img');
    image.alt = '';
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = avatarUrl;
    avatar.append(image);
  }
  const author = element('div', 'xplus-post-author');
  author.append(element('strong', 'xplus-post-name', displayName));
  if (snapshot.authorHandle) {
    author.append(element('span', 'xplus-post-handle', `@${snapshot.authorHandle.replace(/^@/, '')}`));
  }
  if (snapshot.postedAt !== null && Number.isFinite(snapshot.postedAt)) {
    const postedAt = element('time', 'xplus-post-date', formatDateTime(snapshot.postedAt));
    const date = new Date(snapshot.postedAt);
    if (!Number.isNaN(date.getTime())) postedAt.dateTime = date.toISOString();
    author.append(postedAt);
  }
  header.append(avatar, author);
  card.append(header);
  card.append(element('p', 'xplus-post-text', snapshot.text || '未能读取正文，已保留原帖与媒体引用。'));

  if (snapshot.quote) {
    const quote = element('blockquote', 'xplus-post-quote');
    const quoteAuthor = [
      snapshot.quote.authorName,
      snapshot.quote.authorHandle ? `@${snapshot.quote.authorHandle.replace(/^@/, '')}` : '',
    ].filter(Boolean).join(' · ');
    quote.append(element('strong', 'xplus-post-quote-author', quoteAuthor || '引用推文'));
    quote.append(element('p', 'xplus-post-text', snapshot.quote.text || '未能读取引用正文。'));
    quote.append(webLink('查看引用原帖', snapshot.quote.permalink, 'xplus-post-link'));
    card.append(quote);
  }

  if (snapshot.media.length) {
    const mediaList = element('div', 'xplus-post-media');
    for (const media of snapshot.media) {
      const figure = element('figure', 'xplus-post-media-item');
      const label = media.kind === 'video' ? '视频封面' : media.kind === 'image' ? '图片' : '媒体';
      const safeUrl = safeWebUrl(media.previewUrl);
      if (safeUrl) {
        const link = element('a', 'xplus-post-media-link');
        link.href = safeUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.referrerPolicy = 'no-referrer';
        link.setAttribute('aria-label', `在新标签页查看${label}`);
        const image = element('img', 'xplus-post-preview');
        image.alt = media.kind === 'video' ? '已保存的视频封面' : '已保存的媒体预览';
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => {
          link.replaceChildren(element('span', 'xplus-post-media-missing', '预览无法加载，仍可尝试打开媒体引用。'));
        }, { once: true });
        image.src = safeUrl;
        link.append(image);
        figure.append(link);
      } else {
        figure.append(element('span', 'xplus-post-media-missing', '媒体链接不可用，已保留正文。'));
      }
      // 只给视频留说明：封面是静态图，不标出来会被当成普通图片
      if (media.kind === 'video') figure.append(element('figcaption', 'xplus-post-caption', label));
      mediaList.append(figure);
    }
    card.append(mediaList);
  }

  if (snapshot.truncatedByLimit || snapshot.textState !== 'full') {
    const reasons = [];
    if (snapshot.truncatedByLimit) reasons.push('内容超过保存上限');
    if (snapshot.textState === 'partial') reasons.push('页面正文未完整展开');
    if (snapshot.textState === 'unknown') reasons.push('无法确认正文是否完整');
    card.append(element('p', 'xplus-post-incomplete', `快照不完整：${reasons.join('；')}。`));
  }
  const footer = element('footer', 'xplus-post-footer');
  if (seenAt !== undefined) {
    footer.append(element('span', 'xplus-post-seen', `最近浏览 ${formatDateTime(seenAt)}`));
  }
  footer.append(webLink('打开原帖 ↗', snapshot.permalink, 'xplus-post-link'));
  card.append(footer);
  return card;
}

export function bindPageNavigation(
  root: ParentNode,
  notice: HTMLElement,
  getAccount: () => AccountKey | null = () => null,
): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-open-page]')) {
    button.addEventListener('click', async () => {
      const page = button.dataset.openPage;
      if (page !== 'history' && page !== 'options') return;
      button.disabled = true;
      try {
        const accountKey = getAccount();
        await rpc('OPEN_PAGE', { page, ...(accountKey ? { accountKey } : {}) });
      } catch (error) {
        setNotice(notice, `无法打开页面：${errorMessage(error)}`, 'error');
      } finally {
        button.disabled = false;
      }
    });
  }
}

export function bindPageRecheck(recheck: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queue = () => {
    if (document.visibilityState === 'hidden') return;
    clearTimeout(timer);
    timer = setTimeout(recheck, 50);
  };
  window.addEventListener('focus', queue);
  document.addEventListener('visibilitychange', queue);
  const dispose = () => {
    clearTimeout(timer);
    window.removeEventListener('focus', queue);
    document.removeEventListener('visibilitychange', queue);
  };
  window.addEventListener('pagehide', dispose, { once: true });
  return dispose;
}

export function bindSettings(
  root: ParentNode,
  notice: HTMLElement,
  onChange: (state: SettingsState) => void = () => undefined,
): { refresh: () => Promise<void>; getState: () => SettingsState | null } {
  const controls = Array.from(root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]'));
  let state: SettingsState | null = null;
  let saving = false;
  let rereadRequested = false;
  let readFailed = false;
  let readSequence = 0;

  const render = (values = state?.values) => {
    for (const control of controls) {
      const key = control.dataset.setting as keyof Settings;
      if (values) {
        if (control instanceof HTMLInputElement && control.type === 'checkbox') {
          control.checked = values[key] === true;
        } else if (control instanceof HTMLInputElement && control.type === 'radio') {
          control.checked = values[key] === control.value;
        } else {
          control.value = String(values[key]);
        }
      }
      control.disabled = !state || saving;
    }
    if (state) onChange(state);
  };

  const refresh = async () => {
    if (saving) {
      rereadRequested = true;
      return;
    }
    const sequence = ++readSequence;
    try {
      const next = await rpc('SETTINGS_GET', {});
      if (sequence !== readSequence || saving) return;
      if (!state || next.revision >= state.revision) state = next;
      render();
      if (readFailed || notice.dataset.tone !== 'error') setNotice(notice, '设置已保存在此浏览器。', 'success');
      readFailed = false;
    } catch (error) {
      if (sequence !== readSequence || saving) return;
      readFailed = true;
      render();
      setNotice(notice, `无法读取设置：${errorMessage(error)}`, 'error');
    }
  };

  for (const control of controls) {
    control.disabled = true;
    control.addEventListener('change', async () => {
      if (!state || saving) {
        render();
        return;
      }
      const key = control.dataset.setting as keyof Settings;
      const value = control instanceof HTMLInputElement && control.type === 'checkbox'
        ? control.checked
        : control.value;
      const patch = { [key]: value } as Partial<Settings>;
      const expectedRevision = state.revision;
      const hadFocus = document.activeElement === control;
      saving = true;
      readFailed = false;
      readSequence += 1;
      render({ ...state.values, ...patch });
      setNotice(notice, '正在保存…');
      try {
        const next = await rpc('SETTINGS_PATCH', { patch, expectedRevision });
        if (next.revision >= state.revision) state = next;
        setNotice(notice, '设置已保存。', 'success');
      } catch (error) {
        let readSucceeded = false;
        try {
          const persisted = await rpc('SETTINGS_GET', {});
          if (persisted.revision >= state.revision) state = persisted;
          readSucceeded = true;
        } catch {}
        const conflict = error instanceof AppError && error.code === 'STALE_SETTINGS';
        const message = conflict
          ? `设置已在其他页面改变。${readSucceeded ? '已重新读取，请再次选择需要的设置。' : '重新读取失败，暂时显示上次确认的设置，请稍后重试。'}`
          : `${error instanceof AppError && error.code === 'RESPONSE_UNKNOWN' ? '保存结果待确认' : '保存失败'}：${errorMessage(error)}${readSucceeded ? ' 已恢复后台返回的设置。' : ' 暂时显示上次确认的设置，请稍后重新读取。'}`;
        setNotice(notice, message, 'error');
      } finally {
        saving = false;
        render();
        // 保存期间控件被禁用，键盘焦点会丢到页面上；结束后还回去，方向键和空格才能接着操作
        if (hadFocus && document.activeElement === document.body) control.focus();
        if (rereadRequested) {
          rereadRequested = false;
          void refresh();
        }
      }
    });
  }

  const onStorageChanged = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && 'settings' in changes) void refresh();
  };
  browser.storage.onChanged.addListener(onStorageChanged);
  window.addEventListener('pagehide', () => browser.storage.onChanged.removeListener(onStorageChanged), { once: true });
  return { refresh, getState: () => state };
}

export function confirmDeletion(title: string, description: string, confirmLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const dialog = element('dialog', 'xplus-confirm');
    const heading = element('h2', '', title);
    heading.id = `confirm-${crypto.randomUUID()}`;
    const descriptionNode = element('p', 'muted', description);
    descriptionNode.id = `${heading.id}-description`;
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.setAttribute('aria-describedby', descriptionNode.id);
    const actions = element('div', 'button-row dialog-actions');
    const cancel = element('button', 'button', '取消');
    cancel.type = 'button';
    cancel.autofocus = true;
    const confirm = element('button', 'button button-danger', confirmLabel);
    confirm.type = 'button';
    cancel.addEventListener('click', () => dialog.close('cancel'));
    confirm.addEventListener('click', () => dialog.close('confirm'));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      dialog.close('cancel');
    });
    dialog.addEventListener('close', () => {
      const accepted = dialog.returnValue === 'confirm';
      dialog.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
      resolve(accepted);
    }, { once: true });
    actions.append(cancel, confirm);
    dialog.append(heading, descriptionNode, actions);
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}
