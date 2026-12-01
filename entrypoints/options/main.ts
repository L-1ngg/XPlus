import { browser } from 'wxt/browser';
import { errorMessage } from '../../shared/errors';
import { HISTORY_BUDGET } from '../../shared/limits';
import { rpc } from '../../shared/messages';
import {
  bindPageNavigation, bindPageRecheck, bindSettings,
  formatBytes, requiredElement, setNotice,
} from '../../modules/ui';
import '../../modules/ui.css';

const pageNotice = requiredElement('page-notice');
const settings = bindSettings(document, requiredElement('settings-notice'));
let statusSequence = 0;

async function refreshStatus(): Promise<void> {
  const sequence = ++statusSequence;
  const refreshButton = requiredElement<HTMLButtonElement>('refresh-status');
  refreshButton.disabled = true;
  try {
    const { storage } = await rpc('STATUS_GET', {});
    if (sequence !== statusSequence) return;
    requiredElement('storage-bytes').textContent = `${formatBytes(storage.estimatedBytes)} / 100 MiB`;
    requiredElement('storage-count').textContent = `${storage.recordCount.toLocaleString('zh-CN')} 条 · 全部账号`;
    requiredElement<HTMLMeterElement>('storage-meter').value = Math.min(HISTORY_BUDGET, storage.estimatedBytes);
    setNotice(requiredElement('storage-warning'), storage.estimatedBytes >= HISTORY_BUDGET
      ? '历史存储预算已满，增加占用的记录已暂停。可先导出，再到历史页清理记录。' : '', 'error');
  } catch (error) {
    if (sequence !== statusSequence) return;
    requiredElement('storage-bytes').textContent = '存储占用暂不可用';
    setNotice(pageNotice, `无法读取存储状态：${errorMessage(error)}`, 'error');
  } finally {
    if (sequence === statusSequence) refreshButton.disabled = false;
  }
}

requiredElement('refresh-status').addEventListener('click', () => {
  void settings.refresh();
  void refreshStatus();
});
bindPageNavigation(document, pageNotice);
bindPageRecheck(() => {
  void settings.refresh();
  void refreshStatus();
});
const onMessage = (message: unknown) => {
  if (message && typeof message === 'object' && 'type' in message && message.type === 'HISTORY_CHANGED') void refreshStatus();
};
browser.runtime.onMessage.addListener(onMessage);
window.addEventListener('pagehide', () => browser.runtime.onMessage.removeListener(onMessage), { once: true });
void settings.refresh();
void refreshStatus();
