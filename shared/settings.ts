import { browser } from 'wxt/browser';
import type { Settings, SettingsState } from './types';
import { AppError } from './errors';

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  feedEnabled: true,
  historyEnabled: true,
  historyMode: 'detail',
  hidePromoted: false,
  hideTrends: false,
  hideWhoToFollow: false,
  hideSubscription: false,
  cleanShareLinks: false,
};

let pending = Promise.resolve();

export async function getSettings(): Promise<SettingsState> {
  const stored = (await browser.storage.local.get('settings')).settings as SettingsState | undefined;
  return { revision: stored?.revision ?? 0, values: { ...DEFAULT_SETTINGS, ...stored?.values } };
}

export async function patchSettings(patch: Partial<Settings>, expectedRevision: number): Promise<SettingsState> {
  const operation = pending.then(async () => {
    const current = await getSettings();
    if (current.revision !== expectedRevision) throw new AppError('STALE_SETTINGS', '设置已在其他页面改变，请重试。');
    const values = { ...current.values };
    for (const key of Object.keys(patch) as Array<keyof Settings>) {
      if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new AppError('INVALID_REQUEST', '未知设置。');
      const value = patch[key];
      if (key === 'historyMode') {
        if (value !== 'detail' && value !== 'visible') throw new AppError('INVALID_REQUEST', '记录策略无效。');
        values.historyMode = value;
      } else {
        if (typeof value !== 'boolean') throw new AppError('INVALID_REQUEST', '开关值无效。');
        values[key] = value;
      }
    }
    const next = { revision: current.revision + 1, values };
    await browser.storage.local.set({ settings: next });
    return next;
  });
  pending = operation.then(() => undefined, () => undefined);
  return operation;
}
