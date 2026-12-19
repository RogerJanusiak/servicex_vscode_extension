import { readStatus, statusFailure } from './statusRetry';
import * as path from 'path';
import * as vscode from 'vscode';
import { loadConfig, orderedEndpoints, EndpointConfig } from './config';
import { ServiceXApi, NotFoundError, TransformStatus } from './serviceXApi';
import {
  readCacheRecords,
  completedRecords,
  submittedRecords,
  scanDirectory,
  outputPaths,
  listCacheDirectories,
  readLabels,
  CacheDbRecord,
} from './cacheDb';

const apiInstances = new Map<string, ServiceXApi>();

/**
 * A shared ServiceXApi per (endpoint, token) pair, reused for the life of
 * the session instead of a fresh instance every fetch/expand. ServiceXApi
 * already caches its own access token and capability list internally - a
 * brand new instance was throwing that away every time, forcing a token
 * refresh and (once size-fetching landed) a capability check on every single
 * row expansion, even for a backend already checked moments earlier. Keyed
 * on the token too so an edited servicex.yaml naturally gets a fresh
 * instance rather than needing explicit cache invalidation.
 */
export function getServiceXApi(endpoint: EndpointConfig): ServiceXApi {
  const key = `${endpoint.endpoint}::${endpoint.token ?? ''}`;
  let api = apiInstances.get(key);
  if (!api) {
    api = new ServiceXApi(endpoint.endpoint, endpoint.token);
    apiInstances.set(key, api);
  }
  return api;
}

/**
 * Resets every session-lifetime cache this module keeps (the shared
 * ServiceXApi instances and the terminal-transform size memo) - real code
 * never needs this (the whole point is that they persist), but tests do:
 * without it, an api/size cached by one test - built against whatever
 * ServiceXApi/getTransformSize behavior that test stubbed - would silently
 * leak into the next test that happens to reuse the same endpoint or
 * requestId, ignoring its own stubs entirely.
 */
export function clearServiceXApiCache(): void {
  apiInstances.clear();
  terminalSizeCache.clear();
}

export interface CacheEntry {
  transferDetails?: string[];
  protected?: boolean;
  watching?: boolean;
  cacheRoot?: string;
  localWarning?: string;
  checking?: boolean;
  requestId: string;
  title: string;
  status: string;
  submitTime?: Date;
  finishTime?: Date;
  files: number;
  filesCompleted: number;
  filesFailed: number;
  stale: boolean;
  /** Name of the backend the request was actually found on; undefined only
   *  when it wasn't found on any configured backend. */
  backend?: string;
  /** Locally downloaded file paths for this request, from the local cache
   *  record - undefined/empty if nothing has been downloaded yet. */
  fileList?: string[];
  /** Size on disk of this request's downloaded files, in bytes - 0 if
   *  nothing has been downloaded yet (e.g. still SUBMITTED). */
  sizeBytes: number;
  /** Files currently present under dataDir, i.e. downloaded so far - only
   *  ever set for a cache-panel entry (dashboard entries have no local
   *  files at all, so this stays undefined for them). Drives the cache
   *  panel's progress bar showing download progress rather than the
   *  backend's transform-completion progress. */
  downloadedFiles?: number;
  /** Local directory holding this request's downloaded files - undefined
   *  for a still-SUBMITTED request with nothing downloaded yet. */
  dataDir?: string;
  /** True when the backend reports this transform Complete but the local
   *  servicex-client record has not yet been written with a final data_dir
   *  - query_cache.py only writes that once the whole download has finished,
   *  so this means the client is still pulling files down (or about to).
   *  Undefined/false once data_dir is on record, or for any non-Complete
   *  status - only ever set by the real fetch path, not by test fixtures
   *  that don't care about this distinction. */
  awaitingDownload?: boolean;
  /** Code generator this query was submitted with (e.g. "atlasr22",
   *  "uproot-raw", "python"), from the local cache record - the backend's
   *  transform status doesn't report it. Shown in the header of the query
   *  document; undefined when there's no local record to read it from. */
  codegen?: string;
  /** User-set label for this request, from the extension's own
   *  `.servicex/labels.json` (see cacheDb.ts) - independent of anything the
   *  backend or servicex client itself knows about. Only ever set for a
   *  cache-panel entry; the dashboard has no local cache directory to keep
   *  labels.json in. */
  label?: string;
}

/** Formats a byte count as a human-readable size, e.g. "512 B", "1.5 KB", "128.4 MB". */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${exponent === 0 ? value : value.toFixed(1)} ${units[exponent]}`;
}

export type SortBy = 'title' | 'date' | 'files' | 'size' | 'status';
export type SortDirection = 'asc' | 'desc';
export type FailureFilter = 'all' | 'withFailures' | 'withoutFailures';

export interface EntryFilters {
  search?: string;
  status?: Set<string>;
  backend?: Set<string>;
  failures?: FailureFilter;
  dateFrom?: Date;
  dateTo?: Date;
}

/** Applies every active filter dimension to a flat list of entries. */
export function filterEntries(entries: CacheEntry[], filters: EntryFilters): CacheEntry[] {
  const query = filters.search?.trim().toLowerCase();
  return entries.filter((e) => {
    if (query && !e.title.toLowerCase().includes(query)) {
      return false;
    }
    if (filters.status && !filters.status.has(displayStatus(e))) {
      return false;
    }
    if (filters.backend && (!e.backend || !filters.backend.has(e.backend))) {
      return false;
    }
    if (filters.failures === 'withFailures' && e.filesFailed <= 0) {
      return false;
    }
    if (filters.failures === 'withoutFailures' && e.filesFailed > 0) {
      return false;
    }
    if (filters.dateFrom || filters.dateTo) {
      if (!e.submitTime) {
        return false;
      }
      if (filters.dateFrom && e.submitTime < filters.dateFrom) {
        return false;
      }
      if (filters.dateTo && e.submitTime > filters.dateTo) {
        return false;
      }
    }
    return true;
  });
}

function compareEntries(a: CacheEntry, b: CacheEntry, sortBy: SortBy): number {
  if (sortBy === 'title') {
    return a.title.localeCompare(b.title);
  }
  if (sortBy === 'files') {
    return a.files - b.files;
  }
  if (sortBy === 'size') {
    return a.sizeBytes - b.sizeBytes;
  }
  if (sortBy === 'status') {
    return displayStatus(a).localeCompare(displayStatus(b));
  }
  return (a.submitTime?.getTime() ?? 0) - (b.submitTime?.getTime() ?? 0);
}

/** Sorts a flat list of entries by title (A→Z/Z→A), submit date, total file count, size on disk, or status. */
export function sortEntries(entries: CacheEntry[], sortBy: SortBy, direction: SortDirection): CacheEntry[] {
  const sorted = [...entries];
  sorted.sort((a, b) => (direction === 'asc' ? compareEntries(a, b, sortBy) : compareEntries(b, a, sortBy)));
  return sorted;
}

function formatDateTime(value?: Date): string {
  if (!value) {
    return '-';
  }
  return value.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// Every real formatted date/time is the same length (fixed-width numeric
// fields), so this reference sample - not the "-" placeholder for a missing
// date - is what determines the padded width below.
const DATE_TIME_WIDTH = formatDateTime(new Date(2000, 0, 1, 0, 0)).length;

/**
 * Pads a formatted submit date (or the "-" placeholder for a missing one) up
 * to the width of a real date/time, so the "->" before the finish date lands
 * in the same column on every row. Uses non-breaking spaces - plain spaces
 * get collapsed by the tree view's rendering.
 */
function padDateTime(formatted: string): string {
  return formatted.padEnd(DATE_TIME_WIDTH, ' ');
}

/** Combined size on disk of every entry in a group. */
function groupSizeBytes(entries: CacheEntry[]): number {
  return entries.reduce((sum, e) => sum + e.sizeBytes, 0);
}

export class TitleGroupItem extends vscode.TreeItem {
  /**
   * @param entries Entries to display as children (and count in the badge) -
   *   the currently filtered/visible set.
   * @param allEntries The full, unfiltered set of entries for this title,
   *   used for operations like "Clean" that must consider cache hygiene
   *   regardless of what filters happen to be active. Defaults to `entries`
   *   when there is no active filter.
   */
  constructor(
    public readonly title: string,
    public readonly entries: CacheEntry[],
    public readonly allEntries: CacheEntry[] = entries,
    contextValue = 'servicexTitleGroup'
  ) {
    super(title, vscode.TreeItemCollapsibleState.Expanded);
    const totalSize = groupSizeBytes(entries);
    this.description =
      `${entries.length} request${entries.length === 1 ? '' : 's'}` +
      (totalSize > 0 ? ` · ${formatBytes(totalSize)}` : '');
    this.contextValue = contextValue;
    // A stable id (title, scoped by backend when tabbed) so VS Code can tell
    // this is "the same" node across a soft refresh and keep it expanded,
    // rather than treating the freshly-constructed object as a new node and
    // collapsing it - see the live-polling loop in extension.ts, which fires
    // exactly that kind of refresh every few seconds for an expanded row.
    this.id = `${entries[0]?.backend ?? ''}:${title}`;
  }
}

/**
 * Top-level "tab" grouping every entry from one backend - inserted above the
 * usual title-grouped/flat structure only when a source opts into it
 * (`CacheTreeSource.groupByBackend`) and more than one backend is actually
 * present, e.g. the dashboard panel querying several configured endpoints at
 * once. A single-backend setup (the common case for the cache panel) never
 * shows this extra layer.
 */
export class BackendGroupItem extends vscode.TreeItem {
  /** @param error When this backend failed to load, the error message - shown
   *    right on the row (not just buried in a warning toast) and again as
   *    this tab's only child when expanded. */
  constructor(
    public readonly backend: string,
    public readonly entries: CacheEntry[],
    public readonly error?: string
  ) {
    super(backend, vscode.TreeItemCollapsibleState.Expanded);
    if (error) {
      this.description = 'Error loading transforms';
      this.tooltip = error;
      this.iconPath = new vscode.ThemeIcon('error');
    } else {
      this.description = `${entries.length} request${entries.length === 1 ? '' : 's'}`;
      this.iconPath = new vscode.ThemeIcon('server');
    }
    this.contextValue = 'servicexBackendGroup';
    this.id = `backend:${backend}`;
  }
}

/**
 * Every status ServiceX reports that means "this transform will never change
 * again." Anything else (Running, Submitted, Lookup, Pending Lookup, or any
 * future status this doesn't know about) is treated as still in progress -
 * that's what drives showing a progress bar and the dashboard's inline
 * Cancel button, so an unrecognized status defaults to "assume it can still
 * be cancelled" rather than silently hiding the action.
 */
const TERMINAL_STATUSES = new Set(['Complete', 'Canceled', 'Fatal', 'Bad Dataset']);

export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Renders a fixed-width text progress bar from a file count, since a VS Code
 * tree item has no native progress-bar widget to draw one with. Only
 * meaningful once `total` is known to be positive - a request can report 0
 * files while it's still figuring out what it needs to process.
 */
function progressBarLabel(completed: number, total: number, noun = 'files', width = 20): string {
  const ratio = Math.min(1, completed / total);
  const filled = Math.round(ratio * width);
  const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
  return `Progress: ${bar} ${Math.round(ratio * 100)}% (${completed}/${total} ${noun})`;
}

/**
 * Only a usable completed run can replace a previous local copy. Keep
 * partial and unavailable downloads. Terminal failures are a separate
 * explicit part of the plan shown in the confirmation dialog.
 */
export function computeCleanPlan(entries: CacheEntry[]): CacheEntry[] {
  const complete = entries.filter(e =>
    e.status === 'Complete' && !e.awaitingDownload && !e.localWarning && !e.stale && !e.filesFailed &&
    e.filesCompleted > 0 && (e.downloadedFiles === undefined || e.downloadedFiles >= e.filesCompleted)
  );
  complete.sort((a, b) => (b.submitTime?.getTime() ?? 0) - (a.submitTime?.getTime() ?? 0));
  const staleComplete = complete.slice(1);

  const cancelledOrFailed = entries.filter((e) => !e.stale && ['Canceled', 'Fatal', 'Bad Dataset'].includes(e.status));

  return [...staleComplete, ...cancelledOrFailed].filter(e => !e.protected);
}

/** A plain informational row with no children - used for empty/error states. */
export class MessageItem extends vscode.TreeItem {
  constructor(message: string, icon?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    if (icon) {
      this.iconPath = new vscode.ThemeIcon(icon);
    }
  }
}

/**
 * ServiceX reports a transform "Complete" as soon as the backend has
 * produced every file, but the servicex-client still has to pull those
 * files down to dataDir afterward - downloadedFiles (read from disk) lags
 * filesCompleted (the backend's count) during that window. "Complete" would
 * otherwise read as done to a user still waiting on their files, so the
 * cache panel splits that window into two statuses instead: "Waiting for
 * Download" (nothing has landed on disk yet - the transfer hasn't visibly
 * started) and "Downloading" (at least one file has landed - the transfer
 * is actively progressing), so it's visible which one is actually true.
 */
function isAwaitingDownload(entry: CacheEntry): boolean {
  return entry.status === 'Complete' && entry.awaitingDownload === true;
}

export function displayStatus(entry: CacheEntry): string {
  if (entry.status === 'Complete' && entry.filesFailed > 0) return 'Complete with failures';
  if (isAwaitingDownload(entry)) {
    return (entry.downloadedFiles ?? 0) > 0 ? 'Downloading' : 'Waiting for Download';
  }
  return entry.status;
}

/**
 * Shows only status and dates right away - everything else (request ID,
 * file counts, size, backend, downloaded files) is available by expanding
 * the row into its RequestDetailItem children, rather than crowding the
 * collapsed row.
 */
export class RequestItem extends vscode.TreeItem {
  constructor(public readonly entry: CacheEntry, options?: { showTitle?: boolean; contextValue?: string }) {
    super(displayStatus(entry), vscode.TreeItemCollapsibleState.Collapsed);
    this.description =
      (entry.watching ? 'Watching · ' : '') +
      (entry.protected ? 'Protected · ' : '') +
      (entry.label ? `${entry.label} · ` : '') +
      (options?.showTitle ? `${entry.title} · ` : '') +
      `${padDateTime(formatDateTime(entry.submitTime))} → ${formatDateTime(entry.finishTime)}`;
    this.tooltip = [
      `Title: ${entry.title}`,
      ...(entry.label ? [`Label: ${entry.label}`] : []),
      `Request ID: ${entry.requestId}`,
      `Status: ${displayStatus(entry)}`,
      ...(entry.localWarning ? [entry.localWarning] : []),
      `Submitted: ${formatDateTime(entry.submitTime)}`,
      `Finished: ${formatDateTime(entry.finishTime)}`,
      `Files Complete: ${entry.filesCompleted}`,
      `Files Failed: ${entry.filesFailed}`,
      `Files Total: ${entry.files}`,
      ...(entry.backend ? [`Backend: ${entry.backend}`] : []),
      ...((entry.downloadedFiles ?? entry.fileList?.length) ? [`Downloaded files: ${entry.downloadedFiles ?? entry.fileList?.length}`] : []),
      ...(entry.sizeBytes > 0 ? [`Size on disk: ${formatBytes(entry.sizeBytes)}`] : []),
    ].join('\n');
    if (entry.stale || entry.localWarning) {
      this.iconPath = new vscode.ThemeIcon('warning');
    }
    this.contextValue = (options?.contextValue ?? 'servicexCacheRequest') +
      (entry.protected ? '-protected' : '') + (entry.watching ? '-watching' : '');
    // requestId is a real backend-issued id, already globally unique - a
    // stable id here is what lets a soft refresh (see TitleGroupItem above)
    // update this row's contents in place instead of collapsing it.
    this.id = `request:${entry.requestId}`;
  }
}

/** A single read-only fact about a request - shown as a child when its RequestItem is expanded. */
export class RequestDetailItem extends vscode.TreeItem {
  constructor(label: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'servicexRequestDetail';
  }
}

/**
 * Everything about a request besides status/dates (already visible on the
 * collapsed row), one fact per row: request ID and file counts always,
 * size/backend/downloaded-files only when there's something to say.
 */
export function buildRequestDetails(entry: CacheEntry): RequestDetailItem[] {
  const details: RequestDetailItem[] = [
    new RequestDetailItem(`Request ID: ${entry.requestId}`),
    new RequestDetailItem(
      `Files: Complete ${entry.filesCompleted} · Failed ${entry.filesFailed} · Total ${entry.files}`
    ),
  ];
  for (const line of entry.transferDetails ?? []) details.push(new RequestDetailItem(line));
  if (entry.localWarning) details.push(new RequestDetailItem(entry.localWarning));
  if (entry.stale) details.push(new RequestDetailItem('Status unavailable. Refresh to check again.'));
  if (!entry.stale && (!isTerminalStatus(entry.status) || isAwaitingDownload(entry))) {
    // Only successfully transformed files are available to download.
    // The dashboard tracks transformation progress across all inputs.
    if (entry.downloadedFiles !== undefined) {
      if (entry.filesCompleted > 0) {
        details.push(new RequestDetailItem(
          progressBarLabel(entry.downloadedFiles, entry.filesCompleted, 'files downloaded')
        ));
      }
    } else if (entry.files > 0) {
      details.push(new RequestDetailItem(progressBarLabel(entry.filesCompleted, entry.files)));
    }
  }
  // Prefer the count read from disk over the record's file_list: the record
  // has none at all for a still-running request, or for a cancelled one
  // whose record is gone entirely.
  const downloaded = entry.downloadedFiles ?? entry.fileList?.length ?? 0;
  if (downloaded > 0) {
    details.push(new RequestDetailItem(`Downloaded files: ${downloaded}`));
  }
  if (entry.sizeBytes > 0) {
    details.push(new RequestDetailItem(`Size on disk: ${formatBytes(entry.sizeBytes)}`));
  }
  if (entry.backend) {
    details.push(new RequestDetailItem(`Backend: ${entry.backend}`));
  }
  return details;
}

export type CacheNode = BackendGroupItem | TitleGroupItem | RequestItem | RequestDetailItem | MessageItem;

/** One backend a source considered, independent of whether it actually
 *  contributed any entries - the difference between "queried fine, just
 *  happens to have nothing" and "failed to load" (with why) is exactly what
 *  lets a BackendGroupItem tab stay visible and explain itself either way,
 *  instead of a failed backend just silently vanishing from the tree. */
export interface BackendStatus {
  name: string;
  error?: string;
}

export interface FetchResult {
  history?: CacheEntry[];
  /** Local preview rows can be displayed before backend lookups settle. */
  pending?: Promise<CacheEntry[]>;
  entries: CacheEntry[];
  /** Every backend the source considered, for sources that opt into
   *  `groupByBackend` - drives which BackendGroupItem tabs exist, so a
   *  backend with zero entries (empty or errored) still gets one. Omitted
   *  entirely by sources that don't use backend tabs. */
  backends?: BackendStatus[];
}

/**
 * Where a CacheTreeProvider's entries come from and how it should present
 * them - lets the same tree (grouping, filtering, sorting, backend tabs) back
 * both the local-cache panel and the dashboard panel, which differ only in
 * how entries are fetched and which context-menu actions make sense for them.
 */
export interface CacheTreeSource {
  fetchEntries: (active?: () => boolean, publish?: (entries: CacheEntry[]) => void) => Promise<FetchResult>;
  /** contextValue stamped on every RequestItem this source produces - selects
   *  which per-request context-menu commands package.json shows for it. */
  itemContextValue: string;
  /** contextValue stamped instead of `itemContextValue` on a RequestItem
   *  whose entry has a non-terminal status (see isTerminalStatus) - lets
   *  package.json show extra actions (the dashboard's inline Cancel button)
   *  only on requests that could actually still be cancelled. Sources that
   *  don't offer such actions (the cache panel) leave this unset, so every
   *  RequestItem just gets `itemContextValue` regardless of status. */
  runningItemContextValue?: string;
  /** contextValue stamped on every TitleGroupItem this source produces. */
  groupContextValue: string;
  /** Shown when there are no entries at all. */
  emptyMessage: string;
  /** Shown when entries exist but every one is hidden by the active filters. */
  noMatchMessage: string;
  /** Insert a top-level per-backend "tab" layer above the usual title-grouped/
   *  flat structure - only takes effect once the fetch considered more than
   *  one backend, so a single-backend setup is unaffected. A backend with no
   *  entries (empty or errored) still gets its own tab rather than vanishing. */
  groupByBackend?: boolean;
  /** Whether the tree groups by title initially. Defaults to true (matching
   *  the cache panel's long-standing behavior) when unset. */
  defaultGroupingEnabled?: boolean;
  /**
   * Fetches one entry's current output size in bytes, on demand - called
   * only when that entry's own row is expanded (never eagerly for a whole
   * list), since it costs a real network call the cache panel's local
   * scan doesn't. Resolves undefined when the size genuinely
   * isn't available (backend lacks the capability, or the fetch failed) so
   * the caller can just omit the row rather than surfacing an error for
   * something that isn't the entry's fault. Unset for sources that have no
   * such notion (the cache panel already shows local disk size for free).
   */
  fetchTransformSize?: (entry: CacheEntry) => Promise<number | undefined>;
}

export class CacheTreeProvider implements vscode.TreeDataProvider<CacheNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<CacheNode | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly initialLoad = new vscode.EventEmitter<void>();
  readonly onDidLoad = this.initialLoad.event;
  get hasSnapshot(): boolean { return this.loaded; }

  private readonly pages = new Map<string, number>();
  private readonly parents = new WeakMap<CacheNode, CacheNode>();
  private readonly children = new WeakMap<CacheNode, CacheNode[]>();
  private rootNodes: CacheNode[] = [];
  private rawEntries: CacheEntry[] = [];
  private backendStatuses: BackendStatus[] = [];
  private loaded = false;
  private generation = 0;
  private pending?: Promise<void>;
  private loading?: Promise<void>;
  private loadError?: MessageItem;
  private sizeRequests = new WeakMap<CacheEntry, Promise<number | undefined>>();
  private lateSizes = new WeakMap<CacheEntry, number>();

  private search = '';
  private statusFilter?: Set<string>;
  private backendFilter?: Set<string>;
  private failureFilter: FailureFilter = 'all';
  private dateFilter?: { from?: Date; to?: Date };

  private sortBy: SortBy = 'date';
  private sortDirection: SortDirection = 'desc';
  private groupingEnabled: boolean;

  constructor(private readonly source: CacheTreeSource = DEFAULT_CACHE_SOURCE) {
    this.groupingEnabled = source.defaultGroupingEnabled ?? true;
  }

  refresh(): void {
    this.generation++;
    this.loading = undefined;
    this.loadError = undefined;
    this.rawEntries = [];
    this.rootNodes = [];
    this.backendStatuses = [];
    this.pending = undefined;
    this.loaded = false;
    this._onDidChangeTreeData.fire();
  }

  /** Loads entries if they haven't been fetched yet, without forcing a re-fetch. */
  async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      await this.getChildren();
    }
    // Cleanup and filter commands require the authoritative statuses.
    await this.pending;
  }

  /** Every currently loaded entry, ignoring any active filter - for
   *  whole-cache operations ("Delete All", "Clean All Groups") that must act
   *  on everything present, not just what happens to be visible. */
  getEntries(): CacheEntry[] {
    return this.rawEntries;
  }

  /** Distinct statuses among the currently loaded entries, for building a filter picker. */
  getAvailableStatuses(): string[] {
    return Array.from(new Set(this.rawEntries.map((e) => displayStatus(e)))).sort();
  }

  /** Distinct backend names among the currently loaded entries, for building a filter picker. */
  getAvailableBackends(): string[] {
    return Array.from(new Set(this.rawEntries.map((e) => e.backend).filter((b): b is string => !!b))).sort();
  }

  getStatusFilter(): Set<string> | undefined {
    return this.statusFilter;
  }

  /** Restrict the tree to entries whose status is in `statuses`; undefined shows every status. */
  setStatusFilter(statuses: Set<string> | undefined): void {
    this.statusFilter = statuses;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  getBackendFilter(): Set<string> | undefined {
    return this.backendFilter;
  }

  /** Restrict the tree to entries found on one of `backends`; undefined shows every backend. */
  setBackendFilter(backends: Set<string> | undefined): void {
    this.backendFilter = backends;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  getFailureFilter(): FailureFilter {
    return this.failureFilter;
  }

  /** Restrict the tree to entries with/without failed files, or show both. */
  setFailureFilter(filter: FailureFilter): void {
    this.failureFilter = filter;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  getDateFilter(): { from?: Date; to?: Date } | undefined {
    return this.dateFilter;
  }

  /** Restrict the tree to entries submitted within [from, to] (either bound optional); undefined clears it. */
  setDateFilter(range: { from?: Date; to?: Date } | undefined): void {
    this.dateFilter = range && (range.from || range.to) ? range : undefined;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  getSearch(): string {
    return this.search;
  }

  setSearch(value: string): void {
    if (this.search === value.trim()) return;
    this.search = value.trim();
    this.redraw();
  }

  hasActiveFilter(): boolean {
    return !!this.search || !!this.statusFilter || !!this.backendFilter || this.failureFilter !== 'all' || !!this.dateFilter;
  }

  clearAllFilters(): void {
    this.search = '';
    this.statusFilter = undefined;
    this.backendFilter = undefined;
    this.failureFilter = 'all';
    this.dateFilter = undefined;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  getSort(): { sortBy: SortBy; direction: SortDirection } {
    return { sortBy: this.sortBy, direction: this.sortDirection };
  }

  setSort(sortBy: SortBy, direction: SortDirection): void {
    this.sortBy = sortBy;
    this.sortDirection = direction;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  isGroupingEnabled(): boolean {
    return this.groupingEnabled;
  }

  setGroupingEnabled(enabled: boolean): void {
    this.groupingEnabled = enabled;
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  /**
   * Merges `patch` into the currently-loaded entry matching `requestId` and
   * re-renders from already-held data, with no network call of its own -
   * used by the shared live-polling loop (monitor.ts) to keep an
   * expanded running row's status/progress/size current between full
   * refreshes. Returns false without doing anything if that entry isn't
   * currently loaded (e.g. a refresh in the meantime dropped it), which the
   * poller uses as a signal to stop polling for it.
   */
  updateEntry(requestId: string, patch: Partial<CacheEntry>): boolean {
    const index = this.rawEntries.findIndex((e) => e.requestId === requestId);
    if (index === -1) {
      return false;
    }
    this.rawEntries = [
      ...this.rawEntries.slice(0, index),
      { ...this.rawEntries[index], ...patch },
      ...this.rawEntries.slice(index + 1),
    ];
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
    return true;
  }

  private page(backend: string) {
    return this.pages.get(backend) ?? DASHBOARD_ENTRIES_PER_BACKEND_LIMIT;
  }

  includeLookup(entry: CacheEntry) {
    const existing = this.rawEntries.findIndex(e => e.requestId === entry.requestId && e.backend === entry.backend);
    if (existing < 0) this.rawEntries.unshift(entry);
    else this.rawEntries[existing] = entry;
    const backend = this.backendStatuses.find(b => b.name === entry.backend);
    if (backend) backend.error = undefined;
    this.redraw();
  }

  loadMore(backend: string, all = false): void {
    this.pages.set(backend, all ? Infinity : this.page(backend) + DASHBOARD_ENTRIES_PER_BACKEND_LIMIT);
    this.redraw();
  }

  private withHistory(nodes: CacheNode[], backend?: string): CacheNode[] {
    if (!backend || !this.source.groupByBackend) return nodes;
    const total = this.rawEntries.filter(e => e.backend === backend).length;
    const limit = this.page(backend);
    if (total <= limit) return nodes;
    const more = new MessageItem(`Load More · ${limit} of ${total} loaded`, 'add');
    more.description = this.hasActiveFilter() ? 'Filters apply to loaded rows' : undefined;
    more.command = { title: 'Load More', command: 'servicex.loadMore', arguments: [backend] };
    const all = new MessageItem('Show all fetched requests', 'list-unordered');
    all.command = { title: 'Show All', command: 'servicex.loadMore', arguments: [backend, true] };
    return [...nodes, more, all];
  }

  filteredEntries(): CacheEntry[] {
    const counts = new Map<string, number>();
    const visible = !this.source.groupByBackend ? this.rawEntries : this.rawEntries.filter(entry => {
      const backend = entry.backend ?? '';
      const n = (counts.get(backend) ?? 0) + 1;
      counts.set(backend, n);
      return n <= this.page(backend);
    });
    return filterEntries(visible, {
      search: this.search,
      status: this.statusFilter,
      backend: this.backendFilter,
      failures: this.failureFilter,
      dateFrom: this.dateFilter?.from,
      dateTo: this.dateFilter?.to,
    });
  }

  /**
   * Builds the title-grouped/flat node list for one set of filtered entries -
   * used directly at the root when there's no backend-tab layer, and again
   * inside each BackendGroupItem's children when there is one. `rawForGroup`
   * is the unfiltered entries to derive each TitleGroupItem's `allEntries`
   * from (so "Clean" still sees everything for that title/backend regardless
   * of active filters), scoped to just that backend when tabbed.
   */
  /** The contextValue a RequestItem for this entry should carry - the
   *  source's `runningItemContextValue` while the entry is still in
   *  progress (if the source defines one), otherwise its plain
   *  `itemContextValue`. */
  private requestContextValue(entry: CacheEntry): string {
    if (this.source.runningItemContextValue && !entry.stale && !isTerminalStatus(entry.status)) {
      return this.source.runningItemContextValue;
    }
    return this.source.itemContextValue;
  }

  private buildEntryNodes(filtered: CacheEntry[], rawForGroup: CacheEntry[]): CacheNode[] {
    if (this.groupingEnabled) {
      const rawByTitle = new Map<string, CacheEntry[]>();
      for (const e of rawForGroup) {
        const bucket = rawByTitle.get(e.title);
        if (bucket) {
          bucket.push(e);
        } else {
          rawByTitle.set(e.title, [e]);
        }
      }
      return groupByTitle(filtered, this.sortBy, this.sortDirection).map(
        (g) => new TitleGroupItem(g.title, g.entries, rawByTitle.get(g.title), this.source.groupContextValue)
      );
    }
    return sortEntries(filtered, this.sortBy, this.sortDirection).map(
      (e) => new RequestItem(e, { showTitle: true, contextValue: this.requestContextValue(e) })
    );
  }

  /**
   * Rebuilds the visible root nodes from the currently filtered/sorted
   * entries. When the source opts into backend tabs and the fetch considered
   * more than one backend, the root becomes one BackendGroupItem per backend
   * - every configured one, not just those with matching entries, so a
   * backend that came back empty or failed still gets a tab instead of
   * silently disappearing - instead of going straight to the usual
   * title-grouped/flat structure. Each tab's own children are built lazily in
   * getChildren() via the same buildEntryNodes() helper.
   */
  decorate?: (entry: CacheEntry) => void;

  redraw(): void {
    this.rebuildTree();
    this._onDidChangeTreeData.fire();
  }

  private rebuildTree(): void {
    if (this.decorate) this.rawEntries.forEach(this.decorate);
    const filtered = this.filteredEntries();

    this.rootNodes =
      this.source.groupByBackend && this.backendStatuses.length > 1
        ? this.backendStatuses.map(
            (b) => new BackendGroupItem(b.name, filtered.filter((e) => e.backend === b.name), b.error)
          )
        : this.withHistory(this.buildEntryNodes(filtered, this.rawEntries), this.backendStatuses[0]?.name);
  }

  getTreeItem(element: CacheNode): vscode.TreeItem {
    return element;
  }

  private async load(generation: number): Promise<void> {
    const active = () => generation === this.generation;
    const fail = (error: unknown) => {
      if (!active()) return;
      this.rawEntries = [];
      this.backendStatuses = [];
      this.rootNodes = [];
      this.loadError = new MessageItem(`Error: ${(error as Error).message}`, 'error');
      this.loaded = true;
    };
    // Patch only unresolved previews. Preserve label edits and poll updates
    // that happened after the initial snapshot.
    const publish = (entries: CacheEntry[]) => {
      if (!active() || !this.loaded) return;
      const updates = new Map(entries.map(entry => [entry.requestId, entry]));
      this.rawEntries = this.rawEntries.map(row => {
        const update = row.checking && updates.get(row.requestId);
        return update ? { ...update, label: row.label } : row;
      });
      this.rebuildTree();
      this._onDidChangeTreeData.fire();
    };
    try {
      const result = await this.source.fetchEntries(active, publish);
      if (!active()) return;
      this.rawEntries = result.history ?? result.entries;
      this.backendStatuses = result.backends ?? [];
      this.rebuildTree();
      this.loaded = true;
      this.initialLoad.fire();
      if (result.pending) {
        this.pending = result.pending.then(publish).catch(error => {
          fail(error);
          if (active()) this._onDidChangeTreeData.fire();
        });
      }
    } catch (error) {
      fail(error);
    }
  }

  // A slow optional size lookup must not delay the other details. Consume
  // a late result on the targeted redraw without starting a refresh loop.
  private async optionalSize(item: RequestItem, entry: CacheEntry): Promise<number | undefined> {
    if (!this.source.fetchTransformSize || entry.stale) return;
    const ready = this.lateSizes.get(entry);
    if (ready !== undefined) {
      this.lateSizes.delete(entry);
      return ready;
    }
    if (this.sizeRequests.has(entry)) return;
    const request = this.source.fetchTransformSize(entry).catch(() => undefined);
    this.sizeRequests.set(entry, request);
    let deferred = false;
    const result = request.then(size => {
      this.sizeRequests.delete(entry);
      if (deferred && size !== undefined && this.rawEntries.includes(entry)) {
        this.lateSizes.set(entry, size);
        this._onDidChangeTreeData.fire(item);
      }
      return size;
    });
    return Promise.race([result, new Promise<undefined>(resolve => {
      setTimeout(() => { deferred = true; resolve(undefined); }, 0);
    })]);
  }

  getParent(element: CacheNode): CacheNode | undefined {
    return this.parents.get(element);
  }

  async locate(entry: CacheEntry): Promise<RequestItem | undefined> {
    const matches = (e: CacheEntry) => e.requestId === entry.requestId && e.backend === entry.backend;
    if (this.source.groupByBackend && entry.backend) {
      const index = this.rawEntries.filter(e => e.backend === entry.backend).findIndex(matches);
      if (index >= this.page(entry.backend)) {
        this.pages.set(entry.backend, Math.ceil((index + 1) / DASHBOARD_ENTRIES_PER_BACKEND_LIMIT) * DASHBOARD_ENTRIES_PER_BACKEND_LIMIT);
        this.redraw();
      }
    }
    let nodes = await this.getChildren();
    const backend = nodes.find(n => n instanceof BackendGroupItem && n.backend === entry.backend);
    if (backend) nodes = await this.getChildren(backend);
    const group = nodes.find(n => n instanceof TitleGroupItem && n.entries.some(matches));
    if (group) nodes = await this.getChildren(group);
    return nodes.find((n): n is RequestItem => n instanceof RequestItem && matches(n.entry));
  }

  async getChildren(element?: CacheNode): Promise<CacheNode[]> {
    if (element instanceof BackendGroupItem || element instanceof TitleGroupItem) {
      const cached = this.children.get(element);
      if (cached) return cached;
      const rows = await this.buildChildren(element);
      for (const child of rows) this.parents.set(child, element);
      this.children.set(element, rows);
      return rows;
    }
    return this.buildChildren(element);
  }

  private async buildChildren(element?: CacheNode): Promise<CacheNode[]> {
    if (element instanceof BackendGroupItem) {
      if (element.error) {
        return [new MessageItem(element.error, 'error')];
      }
      const nodes = this.buildEntryNodes(
        element.entries,
        this.rawEntries.filter((e) => e.backend === element.backend)
      );
      return this.withHistory(nodes.length ? nodes : [new MessageItem(`No transforms found on ${element.backend}.`)], element.backend);
    }
    if (element instanceof TitleGroupItem) {
      return element.entries.map((e) => new RequestItem(e, { contextValue: this.requestContextValue(e) }));
    }
    if (element instanceof RequestItem) {
      // Re-resolve from rawEntries by id rather than trusting element.entry
      // directly - VS Code can hand back a RequestItem instance from before
      // the most recent refresh/poll when reconciling an already-expanded
      // row, which would otherwise freeze its detail rows (progress bar,
      // size, file counts) at whatever was true when it was first expanded.
      const current = this.rawEntries.find((e) => e.requestId === element.entry.requestId) ?? element.entry;
      const details = buildRequestDetails(current);
      const sizeBytes = await this.optionalSize(element, current);
      if (sizeBytes !== undefined) {
        details.push(new RequestDetailItem(`Size: ${formatBytes(sizeBytes)}`));
      }
      return details;
    }
    if (element) {
      return [];
    }

    while (!this.loaded) {
      this.loading ??= this.load(this.generation);
      await this.loading;
    }
    if (this.loadError) return [this.loadError];

    if (this.backendStatuses.length === 1 && this.backendStatuses[0].error) {
      return [new MessageItem(statusFailure(new Error(this.backendStatuses[0].error)), 'error')];
    }
    if (this.rootNodes.length) {
      return this.rootNodes;
    }
    return [new MessageItem(this.hasActiveFilter() ? this.source.noMatchMessage : this.source.emptyMessage)];
  }
}

/**
 * Default entry source for the local-cache panel: cross-references db.json
 * against live backend status, exactly as CacheTreeProvider always did
 * before dashboard support existed. Used whenever a CacheTreeProvider is
 * constructed with no explicit source (including every existing call site
 * and test), so this is the only source with no backend-tab layer of its own
 * - a request being found on a fallback backend is the rare exception here,
 * not the norm the way it is for the dashboard source.
 */
export const DEFAULT_CACHE_SOURCE: CacheTreeSource = {
  fetchEntries: fetchCacheEntries,
  itemContextValue: 'servicexCacheRequest',
  groupContextValue: 'servicexTitleGroup',
  emptyMessage: 'No cached transform requests found.',
  noMatchMessage: 'No cached requests match the current filters.',
};

async function fetchCacheEntries(
  active = () => true, publish?: (entries: CacheEntry[]) => void
): Promise<FetchResult> {
  const settings = vscode.workspace.getConfiguration('servicex');
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const config = loadConfig(settings.get<string>('configPath') || undefined, workspaceFolder);
  const endpoints = orderedEndpoints(config, settings.get<string>('backend') || undefined);
  const namedApis = endpoints.map((e) => ({
    name: e.name,
    api: getServiceXApi(e),
  }));

  const { records, corrupted } = readCacheRecords(config.cachePath);
  if (corrupted > 0) {
    vscode.window.showWarningMessage(
      `ServiceX: ${corrupted} ${corrupted === 1 ? 'entry' : 'entries'} in the local cache database ` +
        `(db.json) could not be read and ${corrupted === 1 ? 'was' : 'were'} skipped. The rest of the ` +
        'cache is read-only until you back up and repair db.json.'
    );
  }
  const localByRequestId = new Map<string, CacheDbRecord>();
  for (const r of [...completedRecords(records), ...submittedRecords(records)]) {
    if (r.request_id) {
      localByRequestId.set(r.request_id, r);
    }
  }
  // Include UUID directories that db.json no longer knows about. For example, a cancelled or failed transform leaves its download
  // directory behind with no record at all, and listing those is the only
  // way they can be seen (and deleted) rather than silently taking up disk
  // forever. Each directory is named for its request id, so the backend can
  // still be asked what it was - a cancelled one comes back with its real
  // title and "Canceled" status rather than reading as a bare uuid.
  for (const requestId of listCacheDirectories(config.cachePath)) {
    if (!localByRequestId.has(requestId)) {
      localByRequestId.set(requestId, {});
    }
  }

  const labels = readLabels(config.cachePath);
  const requests = Array.from(localByRequestId.entries());
  const resolved = new Map<string, CacheEntry>();
  let next = 0;
  let previewShown = false;
  let flush: ReturnType<typeof setTimeout> | undefined;
  const batch: CacheEntry[] = [];
  async function worker() {
    while (active() && next < requests.length) {
      const [id, local] = requests[next++];
      const entry = await fetchOneEntry(namedApis, id, local, config.cachePath, labels[id], active);
      if (!active() || !entry) return;
      entry.cacheRoot = config.cachePath;
      resolved.set(id, entry);
      if (previewShown) {
        batch.push(entry);
        flush ??= setTimeout(() => {
          flush = undefined;
          if (active()) publish?.(batch.splice(0));
        }, 50);
      }
    }
  }
  const pending = Promise.all(Array.from({ length: Math.min(8, requests.length) }, worker))
    .then(() => requests.flatMap(([id]) => resolved.get(id) ?? []))
    .finally(() => clearTimeout(flush));

  // Avoid flicker for fast loads, but never hold the whole view behind
  // the slowest remote request. Keep unresolved rows out of cleanup plans.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const preview = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), 200);
  });
  const entries = await Promise.race([pending, preview]).finally(() => clearTimeout(timer));
  if (entries) return { entries };
  previewShown = true;
  return {
    pending,
    entries: requests.map(([id, local]) => resolved.get(id) ?? {
      checking: true, cacheRoot: config.cachePath, requestId: id, title: local.title || id, status: 'Checking status…',
      submitTime: local.submit_time ? new Date(local.submit_time) : undefined,
      files: 0, filesCompleted: 0, filesFailed: 0, sizeBytes: 0, stale: false,
      dataDir: localDataDir(local, config.cachePath, id),
      fileList: localFileList(local), label: labels[id], codegen: localCodegen(local),
    }),
  };
}

/**
 * Entry source for the dashboard panel: every transform visible to the
 * configured token on each backend (ServiceXApi.getAllTransforms, the same
 * call the web dashboard itself makes), not just ones that happen to be
 * downloaded locally - so unlike the cache panel there's no local file data
 * (fileList/dataDir/sizeBytes/codegen) and no per-request fallback between
 * backends, since a transform's own backend already reported it directly.
 * Queries every configured endpoint unconditionally (regardless of the
 * `servicex.backend` setting, which only picks a *default* for the cache
 * panel's single-request fallback order) and tolerates one backend failing
 * without losing the others' results.
 */
export const DASHBOARD_SOURCE: CacheTreeSource = {
  fetchEntries: fetchDashboardEntries,
  itemContextValue: 'servicexDashboardRequest',
  runningItemContextValue: 'servicexDashboardRequest-running',
  groupContextValue: 'servicexDashboardTitleGroup',
  emptyMessage: 'No transforms found on the dashboard.',
  noMatchMessage: 'No dashboard transforms match the current filters.',
  groupByBackend: true,
  defaultGroupingEnabled: false,
  fetchTransformSize: fetchDashboardTransformSize,
};

/** requestId -> bytes, only ever populated for a terminal entry, whose size
 *  can never change again - lets re-expanding an already-looked-at finished
 *  transform skip the network round trip entirely. A non-terminal entry is
 *  deliberately never cached here: its size is expected to change, and
 *  keeps getting refreshed on every expand (and, while a row is actively
 *  expanded, by the live-polling loop in extension.ts). */
const terminalSizeCache = new Map<string, number>();

/**
 * Looks up the one entry's own backend and asks it for that transform's
 * current size (ServiceXApi.getTransformSize) - undefined for any reason
 * (backend no longer configured, capability missing, request failed) simply
 * means the row shows no size, rather than an error.
 */
async function fetchDashboardTransformSize(entry: CacheEntry): Promise<number | undefined> {
  if (isTerminalStatus(entry.status)) {
    const cached = terminalSizeCache.get(entry.requestId);
    if (cached !== undefined) {
      return cached;
    }
  }
  if (!entry.backend) {
    return undefined;
  }
  const settings = vscode.workspace.getConfiguration('servicex');
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const config = loadConfig(settings.get<string>('configPath') || undefined, workspaceFolder);
  const endpoint = config.endpoints.find((e) => e.name === entry.backend);
  if (!endpoint) {
    return undefined;
  }
  try {
    const size = await getServiceXApi(endpoint).getTransformSize(entry.requestId);
    if (size !== undefined && isTerminalStatus(entry.status)) {
      terminalSizeCache.set(entry.requestId, size);
    }
    return size;
  } catch {
    return undefined;
  }
}

/**
 * A facility can have far more transforms on the dashboard than were ever
 * downloaded locally, since it's every transform the token can see there -
 * not just the user's own cache. Capping each backend to its most recent
 * entries independently (rather than one global cap) keeps every configured
 * facility represented instead of a single busy one crowding out the rest.
 */
const DASHBOARD_ENTRIES_PER_BACKEND_LIMIT = 30;

function mostRecentFirst(statuses: TransformStatus[]): TransformStatus[] {
  return [...statuses].sort((a, b) => (b.submitTime?.getTime() ?? 0) - (a.submitTime?.getTime() ?? 0)
    || a.requestId.localeCompare(b.requestId));
}

async function fetchDashboardEntries(active = () => true): Promise<FetchResult> {
  const settings = vscode.workspace.getConfiguration('servicex');
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const config = loadConfig(settings.get<string>('configPath') || undefined, workspaceFolder);

  const results = await Promise.all(
    config.endpoints.map(async (e) => {
      try {
        const statuses = await readStatus(() => getServiceXApi(e).getAllTransforms(), active);
        return {
          name: e.name,
          statuses: mostRecentFirst(Array.from(new Map(statuses.map(s => [s.requestId, s])).values())),
          error: undefined as Error | undefined,
        };
      } catch (err) {
        return { name: e.name, statuses: [] as TransformStatus[], error: err as Error };
      }
    })
  );

  const failed = results.filter((r) => r.error);
  if (active() && failed.length > 0) {
    vscode.window.showWarningMessage(
      `ServiceX: couldn't load dashboard transforms from ${failed.map((f) => f.name).join(', ')}: ` +
        failed.map((f) => f.error!.message).join('; ')
    );
  }

  return {
    history: results.flatMap(({ name, statuses }) => statuses.map(s => dashboardEntry(s, name))),
    entries: results.flatMap(({ name, statuses }) =>
      statuses.slice(0, DASHBOARD_ENTRIES_PER_BACKEND_LIMIT).map(s => dashboardEntry(s, name))),
    // Every configured backend, not just ones that returned entries - so
    // BackendGroupItem can give a failed or genuinely-empty backend its own
    // tab instead of it just disappearing from the tree.
    backends: results.map((r) => ({ name: r.name, error: r.error?.message })),
  };
}

export function dashboardEntry(remote: TransformStatus, backend: string): CacheEntry {
  return {
    requestId: remote.requestId,
    title: remote.title || 'No Title',
    status: remote.status,
    submitTime: remote.submitTime,
    finishTime: remote.finishTime,
    files: remote.files,
    filesCompleted: remote.filesCompleted,
    filesFailed: remote.filesFailed,
    stale: false,
    backend,
    sizeBytes: 0,
  };
}

function localFileList(local: CacheDbRecord): string[] | undefined {
  return Array.isArray(local.file_list) ? (local.file_list as string[]) : undefined;
}

/**
 * Where a request's downloaded files live. The servicex Python client only
 * writes `data_dir` into its db.json record once the whole download has
 * finished (query_cache.py: cache_submitted_transform omits it, and only
 * cache_transform sets it), but it creates and starts filling the directory
 * far earlier - on the first status poll, at a path derived purely from the
 * request id (query_cache.py's cache_path_for_transform). Falling back to
 * that derived path is what makes a still-running request's real download
 * progress visible at all, instead of reading as 0 until the moment it
 * finishes.
 */
function localDataDir(local: CacheDbRecord, cachePath?: string, requestId?: string): string | undefined {
  if (typeof local.data_dir === 'string' && path.isAbsolute(local.data_dir)) {
    return local.data_dir;
  }
  return cachePath && requestId ? path.join(cachePath, requestId) : undefined;
}

function localCodegen(local: CacheDbRecord): string | undefined {
  return typeof local.codegen === 'string' ? local.codegen : undefined;
}

export async function downloadProgress(
  local: CacheDbRecord, dataDir: string | undefined,
  remote: Pick<CacheEntry, 'status' | 'files' | 'filesCompleted' | 'filesFailed'>
) {
  const stats = dataDir ? await scanDirectory(dataDir) : undefined;
  const fileList = localFileList(local);
  const expected = remote.filesCompleted;
  const count = stats && dataDir ? outputPaths(dataDir, stats.files, fileList).length : 0;
  const downloadedFiles = Math.min(count, expected);
  const urlsOnly = !fileList?.length && Array.isArray(local.signed_url_list) && local.signed_url_list.length > 0;
  const finalized = !!fileList?.length || typeof local.data_dir === 'string';
  const awaitingDownload = remote.status === 'Complete' && !remote.filesFailed &&
    !finalized && !urlsOnly && downloadedFiles < expected;
  let localWarning: string | undefined;
  if (urlsOnly) localWarning = 'Signed URLs only. No local download requested.';
  else if (finalized && stats?.unavailable) localWarning = 'Download directory unavailable. Check storage access.';
  else if (finalized && downloadedFiles < expected) localWarning = `Missing local outputs: ${expected - downloadedFiles}`;
  return {
    dataDir, fileList, sizeBytes: stats?.sizeBytes ?? 0, downloadedFiles,
    awaitingDownload, localWarning,
  };
}

async function fetchOneEntry(
  apis: { name: string; api: ServiceXApi }[],
  requestId: string,
  local: CacheDbRecord,
  cachePath?: string,
  label?: string,
  active = () => true
): Promise<CacheEntry | undefined> {
  let lastError: unknown;

  for (const { name, api } of apis) {
    try {
      if (!active()) break;
      const remote = await readStatus(() => api.getTransformStatus(requestId), active);
      if (!active()) return;

      return {
        requestId,
        title: remote.title || local.title || 'No Title',
        status: remote.status,
        submitTime: remote.submitTime,
        finishTime: remote.finishTime,
        files: remote.files,
        filesCompleted: remote.filesCompleted,
        filesFailed: remote.filesFailed,
        stale: false,
        backend: name,
        ...await downloadProgress(local, localDataDir(local, cachePath, requestId), remote),
        codegen: localCodegen(local),
        label,
      };
    } catch (e) {
      lastError = e;
      if (e instanceof NotFoundError) {
        // Not on this backend - try the next configured one before giving up.
        continue;
      }
      // Any other failure (auth, network, server error) - don't keep trying
      // other backends for it, surface it directly.
      break;
    }
  }

  if (!active()) return;
  const dir = localDataDir(local, cachePath, requestId);
  const stats = dir ? await scanDirectory(dir) : undefined;
  return {
    requestId,
    title: local.title || 'No Title',
    status:
      lastError instanceof NotFoundError
        ? 'Not found on any backend'
        : statusFailure(lastError),
    submitTime: local.submit_time ? new Date(local.submit_time) : undefined,
    finishTime: undefined,
    files: 0,
    filesCompleted: 0,
    filesFailed: 0,
    stale: true,
    fileList: localFileList(local),
    sizeBytes: stats?.sizeBytes ?? 0,
    downloadedFiles: dir && stats ? outputPaths(dir, stats.files, localFileList(local)).length : 0,
    dataDir: localDataDir(local, cachePath, requestId),
    codegen: localCodegen(local),
    label,
  };
}

/**
 * Group entries with the same title together (entries within a group are
 * always ordered newest-first). Groups themselves are ordered by title, by
 * their most recent submit time, by the most recent entry's total file
 * count, or by the group's combined size on disk, per `sortBy`/`direction`.
 * Mirrors core._group_by_title in the Python CLI when using the defaults.
 */
export function groupByTitle(
  entries: CacheEntry[],
  sortBy: SortBy = 'date',
  direction: SortDirection = 'desc'
): TitleGroupItem[] {
  const byTitle = new Map<string, CacheEntry[]>();
  for (const e of entries) {
    const bucket = byTitle.get(e.title);
    if (bucket) {
      bucket.push(e);
    } else {
      byTitle.set(e.title, [e]);
    }
  }

  const groups = Array.from(byTitle.entries()).map(([title, groupEntries]) => {
    groupEntries.sort((a, b) => (b.submitTime?.getTime() ?? 0) - (a.submitTime?.getTime() ?? 0));
    return { title, groupEntries };
  });

  groups.sort((a, b) => {
    // "size" sorts groups by their combined size on disk (matching the total
    // shown in the group's badge) rather than a single representative entry
    // - unlike date/files, per-request sizes in a group genuinely add up to
    // something meaningful.
    const cmp =
      sortBy === 'size'
        ? groupSizeBytes(a.groupEntries) - groupSizeBytes(b.groupEntries)
        : compareEntries(a.groupEntries[0], b.groupEntries[0], sortBy);
    return direction === 'asc' ? cmp : -cmp;
  });

  return groups.map((g) => new TitleGroupItem(g.title, g.groupEntries));
}
