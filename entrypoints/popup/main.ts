import { browser } from 'wxt/browser';
import { errorMessage } from '../../shared/errors';
import { rpc } from '../../shared/messages';
import type { AccountKey, ModuleStatus } from '../../shared/types';
import {
  accountLabel, bindPageNavigation, bindPageRecheck, bindSettings,
  formatBytes, requiredElement, setNotice,
} from '../../modules/ui';
import '../../modules/ui.css';

const pageNotice = requiredElement('page-notice');
const accountTitle = requiredElement('current-account');
const accountHint = requiredElement('account-hint');
const statuses = {
  history: requiredElement('history-status'),
  feed: requiredElement('feed-status'),
  cleanup: requiredElement('cleanup-status'),
  share: requiredElement('share-status'),
};
let accountKey: AccountKey | null = null;
let currentPage: ModuleStatus | null = null;
let statusSequence = 0;
const settings = bindSettings(document, requiredElement('settings-notice'), () => renderStatus());

function renderStatus(): void {
  const values = settings.getState()?.values;
  if (!values) return;
  if (!values.enabled) {
    statuses.history.textContent = '扩展已关闭，记录已暂停';
    statuses.feed.textContent = '扩展已关闭';
    statuses.cleanup.textContent = '扩展已关闭';
    statuses.share.textContent = '扩展已关闭';
    return;
  }
  statuses.history.textContent = !values.historyEnabled ? '已关闭，保留已有历史'
    : currentPage?.history || (accountKey ? '等待页面确认记录状态' : '未识别到当前账号，记录已暂停');
  statuses.feed.textContent = !values.feedEnabled ? '已关闭'
    : currentPage?.feed || '等待“为你推荐”页面';
  const enabledCleanup = [values.hidePromoted, values.hideTrends, values.hideWhoToFollow, values.hideSubscription].filter(Boolean).length;
  statuses.cleanup.textContent = !enabledCleanup ? '未开启'
    : currentPage?.cleanup && currentPage.cleanup !== '未开启' ? currentPage.cleanup
    : `已开启 ${enabledCleanup} 项，等待页面状态`;
  statuses.share.textContent = !values.cleanShareLinks ? '未开启'
    : currentPage?.share || '已开启，等待页面确认可用性';
}

async function refreshStatus(): Promise<void> {
  const sequence = ++statusSequence;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    const result = await rpc('STATUS_GET', tab?.id === undefined ? {} : { tabId: tab.id });
    if (sequence !== statusSequence) return;
    currentPage = result.pages.find((page) => page.tabId === tab?.id) ?? null;
    accountKey = currentPage?.accountKey ?? null;
    accountTitle.textContent = accountKey ? accountLabel(accountKey) : '未识别到当前账号';
    accountHint.textContent = accountKey
      ? '当前 X 页面的账号；历史按账号分别保存。'
      : '记录已暂停。打开已登录的 X 页面后自动识别。';
    requiredElement('storage-summary').textContent = `本地共 ${result.storage.recordCount.toLocaleString('zh-CN')} 条 · ${formatBytes(result.storage.estimatedBytes)}`;
    renderStatus();
  } catch (error) {
    if (sequence !== statusSequence) return;
    currentPage = null;
    accountKey = null;
    accountTitle.textContent = '无法读取当前页面状态';
    accountHint.textContent = '可进入历史页查看已保存的账号。';
    for (const status of Object.values(statuses)) status.textContent = '状态暂不可用';
    setNotice(pageNotice, errorMessage(error), 'error');
  }
}

bindPageNavigation(document, pageNotice, () => accountKey);
bindPageRecheck(() => {
  void settings.refresh();
  void refreshStatus();
});
void settings.refresh();
void refreshStatus();
