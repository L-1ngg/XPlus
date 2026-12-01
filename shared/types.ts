export type AccountKey = `handle:${string}`;
export type HistoryMode = 'detail' | 'visible';

export interface PostSnapshot {
  postId: string;
  permalink: string;
  authorHandle: string;
  authorName: string;
  avatarUrl: string | null;
  text: string;
  textState: 'full' | 'partial' | 'unknown';
  postedAt: number | null;
  media: Array<{ kind: 'image' | 'video' | 'unknown'; previewUrl: string }>;
  quote: {
    postId: string | null;
    permalink: string | null;
    authorHandle: string | null;
    authorName: string | null;
    text: string;
  } | null;
  truncatedByLimit: boolean;
}

export interface HistoryRecord {
  accountKey: AccountKey;
  postId: string;
  snapshot: PostSnapshot;
  firstSeenAt: number;
  lastSeenAt: number;
  contentObservedAt: number;
  estimatedBytes: number;
}

export interface CaptureContext {
  contextId: string;
  status: 'active' | 'paused' | 'closed';
  browserSessionId: string;
  tabId: number;
  documentId: string;
  pageInstanceId: string;
  viewSequence: number;
  accountKey: AccountKey;
  routeKey: string;
  deleteEpochAtStart: number;
}

export interface CaptureProposal {
  pageInstanceId: string;
  viewSequence: number;
  accountKey: AccountKey;
  routeKey: string;
}

export interface CaptureEvent {
  kind: 'observe' | 'enrich';
  contextId: string;
  episodeId: string;
  observedAt: number;
  contentObservedAt: number;
  snapshot: PostSnapshot;
}

export interface HistoryQuery {
  accountKey: AccountKey;
  keywords: string;
  authorHandle?: string;
  fromInclusive?: number;
  toExclusive?: number;
  before?: { lastSeenAt: number; postId: string };
}

export interface HistoryQueryResult {
  records: HistoryRecord[];
  nextCursor: HistoryQuery['before'] | null;
  historyRevision: number;
  deleteEpoch: number;
  total: number;
}

export interface AccountState {
  accountKey: AccountKey;
  displayName: string;
  deleteEpoch: number;
  clearEpoch: number;
  historyRevision: number;
  estimatedBytes: number;
  recordCount: number;
}

export interface FeedBatch {
  batchId: string;
  createdAt: number;
  items: PostSnapshot[];
  scrollY: number;
  truncated: boolean;
}

export interface FeedTimeline {
  revision: number;
  batches: FeedBatch[];
  cursor: number;
  liveBinding: {
    batchId: string;
    documentId: string;
    viewSequence: number;
    nativeRootToken: string;
  } | null;
  pendingRefresh: {
    operationId: string;
    baseBatchId: string;
    sourceDocumentId: string;
    sourceContextId: string;
    targetDocumentId: string | null;
    targetContextId: string | null;
    targetViewSequence: number | null;
    targetNativeRootToken: string | null;
    startedAt: number;
    expiresAt: number;
  } | null;
  lastCompletedRefresh: { operationId: string; batchId: string } | null;
}

export interface PageRoute {
  kind: 'home' | 'search' | 'profile' | 'detail' | 'unsupported';
  key: string;
  detailPostId: string | null;
  feed: 'for-you' | 'following' | null;
}

export interface Settings {
  enabled: boolean;
  feedEnabled: boolean;
  historyEnabled: boolean;
  historyMode: HistoryMode;
  hidePromoted: boolean;
  hideTrends: boolean;
  hideWhoToFollow: boolean;
  hideSubscription: boolean;
  cleanShareLinks: boolean;
}

export interface SettingsState {
  revision: number;
  values: Settings;
}

export interface ModuleStatus {
  accountKey: AccountKey | null;
  history: string;
  feed: string;
  share: string;
  cleanup: string;
  updatedAt: number;
}
