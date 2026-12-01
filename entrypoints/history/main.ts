import { browser } from 'wxt/browser';
import { AppError, errorMessage } from '../../shared/errors';
import { PAGE_SIZE } from '../../shared/limits';
import { rpc } from '../../shared/messages';
import type { ResultPayloads } from '../../shared/messages';
import type { AccountKey, HistoryQuery, HistoryRecord } from '../../shared/types';
import {
  accountLabel, bindPageNavigation, bindPageRecheck, confirmDeletion, createPostCard,
  element, formatBytes, formatDateTime, requiredElement, setNotice,
} from '../../modules/ui';
import '../../modules/ui.css';

const MAX_SELECTED_RECORDS = 1000;
const accountSelect = requiredElement<HTMLSelectElement>('account-select');
const filters = requiredElement<HTMLFormElement>('filters');
const keywords = requiredElement<HTMLInputElement>('keywords');
const author = requiredElement<HTMLInputElement>('author');
const dateFrom = requiredElement<HTMLInputElement>('date-from');
const dateTo = requiredElement<HTMLInputElement>('date-to');
const list = requiredElement('history-list');
const notice = requiredElement('page-notice');
const selectAll = requiredElement<HTMLInputElement>('select-all');
const deleteSelected = requiredElement<HTMLButtonElement>('delete-selected');
const clearAccount = requiredElement<HTMLButtonElement>('clear-account');
const loadMore = requiredElement<HTMLButtonElement>('load-more');
const retryQuery = requiredElement<HTMLButtonElement>('retry-query');
const exportButton = requiredElement<HTMLButtonElement>('export-history');
const cancelExportButton = requiredElement<HTMLButtonElement>('cancel-export');
const exportProgress = requiredElement('export-progress');
const revisionFloors = new Map<AccountKey, number>();
const epochFloors = new Map<AccountKey, number>();
const selected = new Set<string>();
const rows = new Map<string, { checkbox: HTMLInputElement; deleteButton: HTMLButtonElement }>();
let accounts: ResultPayloads['ACCOUNTS_LIST'] = [];
let accountKey: AccountKey | null = null;
let records: HistoryRecord[] = [];
let total = 0;
let nextCursor: HistoryQuery['before'] | null = null;
let historyRevision = -1;
let deleteEpoch: number | null = null;
let queryGeneration = 0;
let activeQueryId = '';
let querying = false;
let filterPending = false;
let queryFailed = false;
let deleting = false;
let confirming = false;
let refreshAvailable = false;
let composing = false;
let disposed = false;
let initialized = false;
let metadataSequence = 0;
let statusSequence = 0;
let filterTimer: ReturnType<typeof setTimeout> | undefined;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

interface ExportTask {
  accountKey: AccountKey;
  port: ReturnType<typeof browser.runtime.connect>;
  chunks: string[];
  nextSequence: number;
  started: boolean;
  bytes: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

let activeExport: ExportTask | null = null;

function updateControls(): void {
  const busy = querying || filterPending || deleting || confirming;
  const count = selected.size;
  const selectableRecords = records.slice(0, MAX_SELECTED_RECORDS);
  selectAll.disabled = busy || !records.length;
  selectAll.checked = selectableRecords.length > 0 && count === selectableRecords.length
    && selectableRecords.every((record) => selected.has(record.postId));
  selectAll.indeterminate = count > 0 && !selectAll.checked;
  requiredElement('selection-label').textContent = records.length
    ? records.length > MAX_SELECTED_RECORDS
      ? `选择已加载的前 ${MAX_SELECTED_RECORDS} 条（共 ${records.length} 条）`
      : `选择已加载的 ${records.length} 条`
    : '选择已加载记录';
  requiredElement('selection-limit').textContent = count >= MAX_SELECTED_RECORDS
    ? `已选择 ${MAX_SELECTED_RECORDS} 条，达到单次删除上限。可取消部分选择后继续勾选；删除该账号全部历史请使用“清空当前账号”。`
    : `每次最多选择 ${MAX_SELECTED_RECORDS} 条，可分批删除；删除该账号全部历史请使用“清空当前账号”。`;
  deleteSelected.textContent = deleting ? '正在删除…' : `删除已选 (${count})`;
  deleteSelected.disabled = busy || !count || count > MAX_SELECTED_RECORDS || deleteEpoch === null;
  clearAccount.disabled = busy || !accountKey || deleteEpoch === null;
  accountSelect.disabled = (!accountKey && !accounts.length) || deleting || confirming;
  loadMore.hidden = !nextCursor;
  loadMore.disabled = busy || refreshAvailable;
  loadMore.textContent = querying && records.length ? '正在加载…' : `加载更多（${PAGE_SIZE} 条）`;
  retryQuery.hidden = !queryFailed;
  retryQuery.disabled = busy;
  const hasActiveFilters = Boolean(keywords.value.trim() || author.value.trim() || dateFrom.value || dateTo.value);
  const confirmedEmpty = deleteEpoch !== null && !querying && !filterPending && !hasActiveFilters && total === 0 && !refreshAvailable;
  exportButton.disabled = !accountKey || !!activeExport || deleting || confirming || confirmedEmpty;
  cancelExportButton.hidden = !activeExport;
  requiredElement('refresh-banner').hidden = !refreshAvailable;
  requiredElement<HTMLButtonElement>('refresh-results').disabled = deleting || confirming || querying || filterPending;
  for (const controls of rows.values()) {
    controls.checkbox.disabled = busy || (count >= MAX_SELECTED_RECORDS && !selected.has(controls.checkbox.value));
    controls.checkbox.checked = selected.has(controls.checkbox.value);
    controls.deleteButton.disabled = busy || deleteEpoch === null;
  }
  list.setAttribute('aria-busy', String(querying || filterPending || deleting));
}

function setEmpty(title: string, description: string): void {
  requiredElement('empty-title').textContent = title;
  requiredElement('empty-description').textContent = description;
  requiredElement('empty-state').hidden = false;
}

function readFilters(): Omit<HistoryQuery, 'accountKey'> | null {
  let fromInclusive: number | undefined;
  let toExclusive: number | undefined;
  const start = dateFrom.value ? new Date(`${dateFrom.value}T00:00:00`) : null;
  const end = dateTo.value ? new Date(`${dateTo.value}T00:00:00`) : null;
  const authorHandle = author.value.trim().replace(/^@/, '');
  let error = '';
  if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime()))) {
    error = '请输入有效的浏览日期。';
  } else if (start && end && start.getTime() > end.getTime()) {
    error = '起始日期不能晚于截止日期。';
  } else {
    fromInclusive = start?.getTime();
    if (end) {
      end.setDate(end.getDate() + 1);
      toExclusive = end.getTime();
    }
  }
  dateTo.setCustomValidity(error);
  if (!error && !/^[A-Za-z0-9_]{0,15}$/.test(authorHandle)) {
    error = '作者用户名最多 15 位，仅支持字母、数字和下划线。';
  }
  author.setCustomValidity(/^[A-Za-z0-9_]{0,15}$/.test(authorHandle) ? '' : error);
  setNotice(requiredElement('filter-error'), error, 'error');
  if (error) return null;
  return {
    keywords: keywords.value.trim(),
    ...(authorHandle ? { authorHandle } : {}),
    ...(fromInclusive !== undefined ? { fromInclusive } : {}),
    ...(toExclusive !== undefined ? { toExclusive } : {}),
  };
}

function rememberVersion(key: AccountKey, revision: number, epoch?: number): void {
  revisionFloors.set(key, Math.max(revisionFloors.get(key) ?? -1, revision));
  if (epoch !== undefined) epochFloors.set(key, Math.max(epochFloors.get(key) ?? -1, epoch));
}

function addRecord(record: HistoryRecord): void {
  const row = element('div', 'history-record');
  const checkbox = element('input', 'record-select');
  checkbox.type = 'checkbox';
  checkbox.value = record.postId;
  checkbox.setAttribute('aria-label', `选择 ${record.snapshot.authorName || record.snapshot.authorHandle}的推文 ${record.postId}`);
  checkbox.setAttribute('aria-describedby', 'selection-limit');
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) {
      if (selected.size < MAX_SELECTED_RECORDS) selected.add(record.postId);
    } else {
      selected.delete(record.postId);
    }
    updateControls();
  });
  const actions = element('div', 'record-actions');
  const firstSeen = element('span', 'hint', `首次浏览 ${formatDateTime(record.firstSeenAt)}`);
  firstSeen.title = `内容更新 ${formatDateTime(record.contentObservedAt)}`;
  const deleteButton = element('button', 'button button-quiet button-small', '删除浏览历史');
  deleteButton.type = 'button';
  deleteButton.setAttribute('aria-label', `删除 ${record.snapshot.authorName || record.snapshot.authorHandle}的这条浏览历史`);
  deleteButton.addEventListener('click', () => void deleteRecords([record.postId]));
  actions.append(firstSeen, deleteButton);
  row.append(checkbox, createPostCard(record.snapshot, record.lastSeenAt), actions);
  rows.set(record.postId, { checkbox, deleteButton });
  list.append(row);
}

function invalidateQuery(): void {
  queryGeneration += 1;
  activeQueryId = '';
  querying = false;
  selected.clear();
}

async function queryHistory(append = false, staleRetry = 0): Promise<void> {
  clearTimeout(filterTimer);
  clearTimeout(refreshTimer);
  filterPending = false;
  if (disposed) return;
  const key = accountKey;
  const queryFilters = readFilters();
  if (!key || !queryFilters) {
    invalidateQuery();
    records = [];
    rows.clear();
    list.replaceChildren();
    nextCursor = null;
    deleteEpoch = null;
    total = 0;
    requiredElement('result-count').textContent = !key ? '未选择账号' : '请检查筛选条件';
    requiredElement('query-status').textContent = '';
    setEmpty(!key ? '还没有浏览历史' : '日期范围无效',
      !key ? '打开已登录的 X 页面并浏览推文后，记录的账号会出现在这里。' : '调整日期范围后会重新查询。');
    updateControls();
    return;
  }
  if (append && (!nextCursor || querying || filterPending || refreshAvailable)) return;
  const cursor = append ? nextCursor : null;
  if (!append) {
    invalidateQuery();
    records = [];
    rows.clear();
    list.replaceChildren();
    nextCursor = null;
    deleteEpoch = null;
    historyRevision = -1;
    total = 0;
    refreshAvailable = false;
  }
  const generation = queryGeneration;
  const queryId = crypto.randomUUID();
  activeQueryId = queryId;
  querying = true;
  queryFailed = false;
  requiredElement('empty-state').hidden = true;
  requiredElement('result-count').textContent = append ? `已加载 ${records.length} / ${total} 条` : '正在读取历史…';
  requiredElement('query-status').textContent = append ? '正在加载下一页…' : '正在查询…';
  updateControls();

  try {
    const result = await rpc('HISTORY_QUERY', {
      query: { accountKey: key, ...queryFilters, ...(cursor ? { before: cursor } : {}) },
      queryId,
    });
    if (disposed || generation !== queryGeneration || key !== accountKey || activeQueryId !== queryId) return;
    if (result.queryId !== queryId) throw new Error('收到的查询结果不匹配，请重新查询。');
    const belowFloor = result.historyRevision < (revisionFloors.get(key) ?? -1)
      || result.deleteEpoch < (epochFloors.get(key) ?? -1);
    if (belowFloor) {
      if (append && result.deleteEpoch >= (epochFloors.get(key) ?? -1)) {
        refreshAvailable = true;
        requiredElement('query-status').textContent = '有新的浏览记录，请刷新后继续加载';
        return;
      }
      if (staleRetry < 1) {
        await queryHistory(false, staleRetry + 1);
        return;
      }
      throw new Error('记录正在变化，暂未取得最新结果，请重新查询。');
    }
    rememberVersion(key, result.historyRevision, result.deleteEpoch);
    if (append && result.deleteEpoch !== deleteEpoch) {
      await queryHistory();
      return;
    }
    if (append && result.historyRevision !== historyRevision) {
      refreshAvailable = true;
      requiredElement('query-status').textContent = '记录已变化，请刷新后继续加载';
      return;
    }
    const knownIds = new Set(records.map((record) => record.postId));
    for (const record of result.records) {
      if (record.accountKey !== key) throw new Error('账号数据不匹配，请重新查询。');
    }
    for (const record of result.records.slice(0, PAGE_SIZE)) {
      if (knownIds.has(record.postId)) continue;
      knownIds.add(record.postId);
      records.push(record);
      addRecord(record);
    }
    total = result.total;
    historyRevision = result.historyRevision;
    deleteEpoch = result.deleteEpoch;
    nextCursor = result.nextCursor;
    refreshAvailable = false;
    requiredElement('result-count').textContent = `已加载 ${records.length} / ${total.toLocaleString('zh-CN')} 条`;
    requiredElement('query-status').textContent = `已读取 · ${formatDateTime(Date.now())}`;
    if (!records.length) {
      const hasFilters = !!(queryFilters.keywords || queryFilters.authorHandle || queryFilters.fromInclusive !== undefined || queryFilters.toExclusive !== undefined);
      setEmpty(hasFilters ? '没有匹配的记录' : '这个账号还没有浏览历史',
        hasFilters ? '试试减少关键词、调整作者或扩大浏览日期范围。多个筛选条件须同时满足。'
          : '记录可能尚未产生或已超过 90 天。默认只记录在前台打开过详情的主推文。');
    }
  } catch (error) {
    if (disposed || generation !== queryGeneration || key !== accountKey || activeQueryId !== queryId) return;
    queryFailed = true;
    requiredElement('query-status').textContent = '查询失败，未取得最新结果';
    if (!records.length) {
      requiredElement('result-count').textContent = '历史暂不可用';
      setEmpty('无法读取浏览历史', '点击“重新查询”再试。未取得结果不代表历史已被删除。');
    }
    setNotice(notice, errorMessage(error), 'error');
  } finally {
    if (generation === queryGeneration && activeQueryId === queryId && key === accountKey) {
      querying = false;
      updateControls();
    }
  }
}

function queueRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void queryHistory(), 0);
}

function scheduleFilters(immediate = false): void {
  invalidateQuery();
  clearTimeout(filterTimer);
  filterPending = true;
  queryFailed = false;
  nextCursor = null;
  requiredElement('query-status').textContent = '正在等待筛选输入…';
  updateControls();
  if (immediate) void queryHistory();
  else filterTimer = setTimeout(() => void queryHistory(), 200);
}

function renderAccounts(): void {
  const choices = [...accounts];
  if (accountKey && !choices.some((account) => account.accountKey === accountKey)) {
    choices.unshift({ accountKey, displayName: accountLabel(accountKey), count: 0 });
  }
  accountSelect.replaceChildren();
  if (!choices.length) {
    const option = element('option', '', '暂无已记录账号');
    option.value = '';
    accountSelect.append(option);
  } else {
    for (const account of choices) {
      const option = element('option', '', `${accountLabel(account.accountKey)} · ${account.count.toLocaleString('zh-CN')} 条`);
      option.value = account.accountKey;
      option.title = account.displayName;
      accountSelect.append(option);
    }
  }
  accountSelect.value = accountKey ?? '';
  requiredElement('export-scope').textContent = accountKey
    ? `导出 ${accountLabel(accountKey)} 的全部未过期历史，不受当前关键词、作者和日期筛选影响。`
    : '选择账号后可导出该账号的全部未过期历史。';
  updateControls();
}

function selectAccount(key: AccountKey | null): void {
  if (accountKey !== key && !activeExport) exportProgress.textContent = '';
  if (activeExport && activeExport.accountKey !== key) cancelExport('账号已切换，导出已取消。');
  accountKey = key;
  initialized = true;
  invalidateQuery();
  refreshAvailable = false;
  setNotice(notice, '');
  renderAccounts();
  const url = new URL(location.href);
  if (key) url.searchParams.set('accountKey', key);
  else url.searchParams.delete('accountKey');
  window.history.replaceState(null, '', url);
  void queryHistory();
}

async function refreshAccounts(initial = false): Promise<void> {
  const sequence = ++metadataSequence;
  try {
    const found = await rpc('ACCOUNTS_LIST', {});
    if (disposed || sequence !== metadataSequence) return;
    accounts = found;
    if (!initialized && !accountKey) {
      const params = new URLSearchParams(location.search);
      const requested = params.get('accountKey') ?? params.get('account');
      let chosen = requested && /^handle:[a-z0-9_]{1,15}$/i.test(requested)
        ? requested.toLowerCase() as AccountKey : null;
      if (!chosen) {
        try {
          const status = await rpc('STATUS_GET', {});
          if (disposed || sequence !== metadataSequence) return;
          chosen = status.pages.filter((page) => page.accountKey)
            .sort((left, right) => right.updatedAt - left.updatedAt)[0]?.accountKey ?? null;
        } catch {}
      }
      if (disposed || sequence !== metadataSequence) return;
      selectAccount(chosen ?? found[0]?.accountKey ?? null);
    } else {
      if (!accountKey && found[0]) selectAccount(found[0].accountKey);
      else renderAccounts();
    }
  } catch (error) {
    if (disposed || sequence !== metadataSequence) return;
    if (initial) {
      accountSelect.replaceChildren(element('option', '', '账号读取失败'));
      requiredElement('result-count').textContent = '账号暂不可用';
      queryFailed = true;
      setEmpty('无法读取账号', '重新查询会再次读取账号与历史。');
      updateControls();
    }
    setNotice(notice, `无法读取账号：${errorMessage(error)}`, 'error');
  }
}

async function refreshRecordingStatus(): Promise<void> {
  const sequence = ++statusSequence;
  const target = requiredElement('recording-notice');
  try {
    const [settings, status] = await Promise.all([rpc('SETTINGS_GET', {}), rpc('STATUS_GET', {})]);
    if (disposed || sequence !== statusSequence) return;
    if (!settings.values.enabled || !settings.values.historyEnabled) {
      setNotice(target, `${!settings.values.enabled ? 'XPlus 已关闭' : '浏览历史记录已关闭'}，新增记录已暂停。已有历史仍可查询、删除和导出。`);
    } else {
      const page = status.pages.filter((item) => item.accountKey)
        .sort((left, right) => right.updatedAt - left.updatedAt)[0];
      setNotice(target, page ? `当前 X 页面 ${accountLabel(page.accountKey!)}：${page.history || '等待页面确认记录状态'}`
        : '未识别到当前账号，记录已暂停。仍可查看已保存的账号历史。');
    }
  } catch (error) {
    if (disposed || sequence !== statusSequence) return;
    setNotice(target, `记录状态暂不可用：${errorMessage(error)}。`, 'error');
  }
}

async function deleteRecords(postIds: string[] | null, confirmSelection = false): Promise<void> {
  if (!accountKey || deleteEpoch === null || deleting || querying || filterPending || confirming) return;
  if (postIds && postIds.length > MAX_SELECTED_RECORDS) {
    setNotice(notice, `每次最多删除 ${MAX_SELECTED_RECORDS} 条已选记录。请减少选择，或使用“清空当前账号”。`, 'error');
    return;
  }
  const key = accountKey;
  let expectedDeleteEpoch = deleteEpoch;
  const generation = queryGeneration;
  if (postIds && !postIds.length) return;
  if (postIds === null || confirmSelection) {
    confirming = true;
    updateControls();
    try {
      let scopeCount = postIds?.length ?? 0;
      if (postIds === null) {
        const scopeQueryId = crypto.randomUUID();
        const scope = await rpc('HISTORY_QUERY', { query: { accountKey: key, keywords: '' }, queryId: scopeQueryId });
        if (key !== accountKey || generation !== queryGeneration || disposed) return;
        if (scope.queryId !== scopeQueryId) throw new Error('未能确认清空范围，请重新查询。');
        if (scope.deleteEpoch !== expectedDeleteEpoch || scope.historyRevision < (revisionFloors.get(key) ?? -1)) {
          rememberVersion(key, scope.historyRevision, scope.deleteEpoch);
          setNotice(notice, '历史已在其他页面变化，已重新查询。请再次确认需要删除的范围。');
          queueRefresh();
          return;
        }
        expectedDeleteEpoch = scope.deleteEpoch;
        scopeCount = scope.total;
      }
      const accepted = await confirmDeletion(
        postIds === null ? '清空当前账号的浏览历史？' : '删除已选择的浏览历史？',
        postIds === null
          ? `将清空 ${accountLabel(key)} 的全部浏览历史，当前共有 ${scopeCount} 条未过期记录，包括未加载及不符合筛选条件的内容。无法撤销，不影响其他账号或推荐回溯快照。`
          : `将删除 ${accountLabel(key)} 已加载列表中选择的 ${scopeCount} 条浏览历史。无法撤销，不影响 X 原帖和推荐回溯快照。`,
        postIds === null ? '确认清空浏览历史' : `确认删除 ${scopeCount} 条`,
      );
      if (!accepted) return;
      if (key !== accountKey || generation !== queryGeneration || expectedDeleteEpoch !== deleteEpoch) {
        setNotice(notice, '列表已变化，请根据最新结果重新选择。');
        return;
      }
    } catch (error) {
      if (key === accountKey) setNotice(notice, errorMessage(error), 'error');
      return;
    } finally {
      confirming = false;
      updateControls();
    }
  }
  deleting = true;
  invalidateQuery();
  updateControls();
  setNotice(notice, postIds === null ? '正在清空当前账号的浏览历史…' : '正在删除浏览历史…');
  try {
    const result = await rpc('HISTORY_DELETE', { accountKey: key, expectedDeleteEpoch, postIds });
    rememberVersion(key, result.historyRevision, result.deleteEpoch);
    if (key !== accountKey || disposed) return;
    setNotice(notice, `已删除 ${result.deleted} 条浏览历史，正在重新读取结果。`, 'success');
    await queryHistory();
    void refreshAccounts();
  } catch (error) {
    if (key !== accountKey || disposed) return;
    if (error instanceof AppError && error.code === 'RESPONSE_UNKNOWN') {
      setNotice(notice, '删除结果待确认，正在重新查询。请以最新查询结果为准。');
      await queryHistory();
      void refreshAccounts();
    } else if (error instanceof AppError && (error.code.includes('STALE') || error.code.includes('CONFLICT') || error.code.includes('EPOCH'))) {
      setNotice(notice, '历史已变化，本次删除未自动重试。正在重新读取，请确认后重新操作。', 'error');
      await queryHistory();
      void refreshAccounts();
    } else {
      setNotice(notice, `删除失败：${errorMessage(error)}`, 'error');
    }
  } finally {
    deleting = false;
    updateControls();
  }
}

function releaseExport(task: ExportTask): void {
  clearTimeout(task.timer);
  if (activeExport === task) activeExport = null;
  task.chunks.length = 0;
  try { task.port.disconnect(); } catch {}
  updateControls();
}

function cancelExport(message = '导出已取消，未生成文件。'): void {
  if (!activeExport) return;
  releaseExport(activeExport);
  exportProgress.textContent = message;
}

function failExport(task: ExportTask, message: string): void {
  if (activeExport !== task) return;
  releaseExport(task);
  exportProgress.textContent = `导出失败，未生成文件：${message}`;
}

function touchExport(task: ExportTask): void {
  clearTimeout(task.timer);
  task.timer = setTimeout(() => failExport(task, '后台长时间没有返回数据，请稍后重试。'), 30_000);
}

function completeExport(task: ExportTask, count: number, exportedAt: unknown): void {
  if (activeExport !== task || accountKey !== task.accountKey) return;
  if (typeof exportedAt !== 'number' && typeof exportedAt !== 'string') {
    failExport(task, '导出完成信息不完整。');
    return;
  }
  const date = new Date(exportedAt);
  if (!task.started || !task.chunks.length || !Number.isSafeInteger(count) || count < 0 || Number.isNaN(date.getTime())) {
    failExport(task, '导出数据不完整。');
    return;
  }
  if (count === 0) {
    releaseExport(task);
    exportProgress.textContent = `${accountLabel(task.accountKey)} 当前没有可导出的未过期历史记录。`;
    return;
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const handle = task.accountKey.slice('handle:'.length).replace(/[^a-z0-9_]/gi, '_');
  let objectUrl: string | null = null;
  try {
    const blob = new Blob(task.chunks, { type: 'application/x-ndjson;charset=utf-8' });
    objectUrl = URL.createObjectURL(blob);
    const link = element('a');
    link.href = objectUrl;
    link.download = `xplus-history-${handle}-${stamp}.jsonl`;
    document.body.append(link);
    link.click();
    link.remove();
    exportProgress.textContent = `${accountLabel(task.accountKey)}：已完整读取 ${count.toLocaleString('zh-CN')} 条记录并发起下载 · ${formatDateTime(date.getTime())}`;
    const finishedUrl = objectUrl;
    setTimeout(() => URL.revokeObjectURL(finishedUrl), 30_000);
    releaseExport(task);
  } catch (error) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    failExport(task, errorMessage(error));
  }
}

function startExport(): void {
  if (!accountKey || activeExport) return;
  const key = accountKey;
  try {
    const port = browser.runtime.connect({ name: 'history-export' });
    const task: ExportTask = { accountKey: key, port, chunks: [], nextSequence: 0, started: false, bytes: 0, timer: undefined };
    activeExport = task;
    updateControls();
    exportProgress.textContent = `正在读取 ${accountLabel(key)} 的全部未过期历史…`;
    port.onMessage.addListener((message: unknown) => {
      if (activeExport !== task || task.accountKey !== accountKey || disposed) return;
      if (!message || typeof message !== 'object' || !('type' in message)) {
        failExport(task, '收到无法识别的导出数据。');
        return;
      }
      touchExport(task);
      const data = message as Record<string, unknown>;
      switch (data.type) {
        case 'start':
          if (task.started) {
            failExport(task, '导出被重复开始，请重试。');
            return;
          }
          task.started = true;
          break;
        case 'chunk': {
          const sequence = data.sequence;
          if (!task.started || typeof data.chunk !== 'string' || typeof sequence !== 'number'
            || !Number.isSafeInteger(sequence) || sequence < 0
            || sequence !== task.nextSequence) {
            failExport(task, '导出数据顺序不完整，请重试。');
            return;
          }
          task.nextSequence = sequence + 1;
          task.chunks.push(data.chunk);
          task.bytes += new TextEncoder().encode(data.chunk).byteLength;
          exportProgress.textContent = `正在读取 ${accountLabel(key)} · 已接收 ${formatBytes(task.bytes)}`;
          break;
        }
        case 'complete':
          completeExport(task, data.count as number, data.exportedAt);
          break;
        case 'error':
          failExport(task, typeof data.message === 'string' ? data.message : '后台读取失败。');
          break;
        default:
          failExport(task, '收到无法识别的导出数据。');
      }
    });
    port.onDisconnect.addListener(() => {
      const lastError = browser.runtime.lastError;
      if (activeExport === task) failExport(task, lastError?.message || '连接在读取完成前中断。');
    });
    touchExport(task);
    port.postMessage({ version: 1, accountKey: key });
  } catch (error) {
    if (activeExport) failExport(activeExport, errorMessage(error));
    else exportProgress.textContent = `导出失败，未生成文件：${errorMessage(error)}`;
  }
}

const onHistoryChanged = (message: unknown) => {
  if (!message || typeof message !== 'object' || !('type' in message)) return;
  const data = message as Record<string, unknown>;
  if (data.type !== 'HISTORY_CHANGED' || typeof data.accountKey !== 'string'
    || !/^handle:[a-z0-9_]{1,15}$/.test(data.accountKey)
    || typeof data.historyRevision !== 'number' || !Number.isSafeInteger(data.historyRevision)
    || !['ingest', 'delete', 'cleanup'].includes(String(data.reason))) return;
  const key = data.accountKey as AccountKey;
  rememberVersion(key, data.historyRevision);
  void refreshAccounts();
  if (key !== accountKey) return;
  if (data.reason === 'ingest') {
    if (data.historyRevision > historyRevision) {
      refreshAvailable = true;
      updateControls();
    }
  } else {
    if (data.reason === 'cleanup' && historyRevision >= 0 && data.historyRevision <= historyRevision) return;
    invalidateQuery();
    records = [];
    rows.clear();
    list.replaceChildren();
    nextCursor = null;
    deleteEpoch = null;
    requiredElement('query-status').textContent = '历史已删除或到期，正在重新读取…';
    queueRefresh();
    updateControls();
  }
};

accountSelect.addEventListener('change', () => {
  const value = accountSelect.value;
  if (/^handle:[a-z0-9_]{1,15}$/.test(value)) selectAccount(value as AccountKey);
});
keywords.addEventListener('compositionstart', () => {
  composing = true;
  clearTimeout(filterTimer);
  invalidateQuery();
  filterPending = true;
  updateControls();
});
keywords.addEventListener('compositionend', () => {
  composing = false;
  keywords.dispatchEvent(new Event('input'));
});
keywords.addEventListener('input', () => {
  let value = keywords.value.slice(0, 200);
  if (/[\uD800-\uDBFF]$/.test(value)) value = value.slice(0, -1);
  if (value !== keywords.value) keywords.value = value;
  requiredElement('search-count').textContent = `${value.length} / 200`;
  if (!composing) scheduleFilters();
});
author.addEventListener('input', () => scheduleFilters());
dateFrom.addEventListener('change', () => scheduleFilters(true));
dateTo.addEventListener('change', () => scheduleFilters(true));
filters.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!composing) scheduleFilters(true);
});
filters.addEventListener('reset', (event) => {
  event.preventDefault();
  keywords.value = '';
  author.value = '';
  dateFrom.value = '';
  dateTo.value = '';
  requiredElement('search-count').textContent = '0 / 200';
  scheduleFilters(true);
});
selectAll.addEventListener('change', () => {
  selected.clear();
  if (selectAll.checked) {
    for (const record of records.slice(0, MAX_SELECTED_RECORDS)) selected.add(record.postId);
  }
  updateControls();
});
deleteSelected.addEventListener('click', () => void deleteRecords([...selected], true));
clearAccount.addEventListener('click', () => void deleteRecords(null));
loadMore.addEventListener('click', () => void queryHistory(true));
retryQuery.addEventListener('click', () => {
  if (!accountKey) void refreshAccounts(true);
  else void queryHistory();
});
requiredElement('refresh-results').addEventListener('click', () => void queryHistory());
exportButton.addEventListener('click', startExport);
cancelExportButton.addEventListener('click', () => cancelExport());
bindPageNavigation(document, notice, () => accountKey);
bindPageRecheck(() => {
  void refreshAccounts();
  void refreshRecordingStatus();
  void queryHistory();
});
browser.runtime.onMessage.addListener(onHistoryChanged);
const onStorageChanged = (changes: Record<string, unknown>, area: string) => {
  if (area === 'local' && 'settings' in changes) void refreshRecordingStatus();
};
browser.storage.onChanged.addListener(onStorageChanged);
window.addEventListener('pagehide', () => {
  disposed = true;
  clearTimeout(filterTimer);
  clearTimeout(refreshTimer);
  cancelExport();
  browser.runtime.onMessage.removeListener(onHistoryChanged);
  browser.storage.onChanged.removeListener(onStorageChanged);
}, { once: true });
void refreshAccounts(true);
void refreshRecordingStatus();
