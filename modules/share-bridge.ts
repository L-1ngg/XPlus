import type { Settings } from '../shared/types';

export const SHARE_CHANNEL = 'xplus:clipboard:v1';

export class ShareBridge {
  private token = crypto.randomUUID();
  private timer: ReturnType<typeof setInterval>;
  private enabled = false;
  private disposed = false;
  private listener: (event: MessageEvent) => void;

  constructor(settings: Settings, onStatus: (status: string) => void) {
    this.listener = (event) => {
      if (event.source !== window || event.origin !== location.origin) return;
      const message: unknown = event.data;
      if (typeof message !== 'object' || !message) return;
      const data = message as Record<string, unknown>;
      if (data.channel !== SHARE_CHANNEL || data.version !== 1 || data.token !== this.token) return;
      if (data.type === 'health' && typeof data.available === 'boolean') {
        onStatus(this.enabled ? data.available ? '已开启，等待原生复制' : '当前页面无法接管复制，保留原生行为' : '关闭');
      } else if (data.type === 'matched' && (data.path === 'writeText' || data.path === 'copy')) {
        onStatus('已清理本次原生复制链接');
      } else if (data.type === 'error') {
        onStatus('复制适配不可用，保留原生行为');
      }
    };
    window.addEventListener('message', this.listener);
    this.timer = setInterval(() => this.send(), 5000);
    this.update(settings);
  }

  update(settings: Settings): void {
    this.enabled = settings.enabled && settings.cleanShareLinks;
    this.send();
  }

  reset(): void {
    window.postMessage({ channel: SHARE_CHANNEL, version: 1, token: this.token, type: 'reset' }, location.origin);
  }

  private send(): void {
    if (!this.disposed) window.postMessage({
      channel: SHARE_CHANNEL, version: 1, token: this.token, type: 'control', enabled: this.enabled,
    }, location.origin);
  }

  destroy(): void {
    this.enabled = false;
    this.send();
    this.disposed = true;
    clearInterval(this.timer);
    window.removeEventListener('message', this.listener);
  }
}
