import * as fs from 'fs';
import * as vscode from 'vscode';
import { CacheEntry, CacheNode, CacheTreeProvider, RequestItem, dashboardEntry, displayStatus,
  formatBytes, getServiceXApi, groupByTitle } from './cacheTreeProvider';
import { TransformStatus } from './serviceXApi';
import { ServiceXConfig } from './config';
import { DecodedSelection } from './queryDecoder';
import { readStatus } from './statusRetry';
import { dateOf, exportSamples, failureSummary, protectionKey, safeLink } from './workflowTools';

export interface Panel {
  provider: CacheTreeProvider;
  view: vscode.TreeView<CacheNode>;
  updateFilters: () => void;
}

export async function reveal(panel: Panel, entry: CacheEntry) {
  const { provider, view } = panel;
  const current = provider.getEntries().find(e => e.requestId === entry.requestId) ?? entry;
  let row = await provider.locate(current);
  if (!row && provider.hasActiveFilter()) {
    if (await vscode.window.showInformationMessage('Filters hide this request. Clear them to reveal it?',
      'Clear Filters') !== 'Clear Filters') return;
    provider.clearAllFilters();
    panel.updateFilters();
    row = await provider.locate(current);
  }
  if (row) await view.reveal(row, { select: true, focus: true, expand: true });
  else vscode.window.showInformationMessage('The request is no longer in this view. Try refreshing.');
}

export async function findTransform(cache: Panel, dashboard: Panel) {
  // Include the complete in-memory history, with no per-keystroke fetches.
  await Promise.all([cache.provider.getChildren(), dashboard.provider.getChildren()]);
  const matches = new Map<string, { entry: CacheEntry; panels: Panel[] }>();
  for (const panel of [cache, dashboard]) {
    for (const entry of panel.provider.getEntries()) {
      const key = entry.requestId;
      const match = matches.get(key);
      if (match) match.panels.push(panel);
      else matches.set(key, { entry, panels: [panel] });
    }
  }
  const rows = [...matches.values()].map(({ entry, panels }) => ({
    entry, panels, label: entry.title, description: [entry.label, entry.backend, displayStatus(entry)].filter(Boolean).join(' · '),
    detail: `${entry.requestId} · ${dateOf(entry)}`,
  }));
  const pick = await vscode.window.showQuickPick(rows, {
    title: 'Find Transform · all fetched requests', matchOnDescription: true, matchOnDetail: true,
    placeHolder: 'Title, label or request ID. For an unlisted ID use ServiceX: Look Up Request ID.',
  });
  if (!pick) return;
  const where = pick.panels.length > 1 ? await vscode.window.showQuickPick(['Cache', 'Dashboard']) :
    pick.panels[0] === cache ? 'Cache' : 'Dashboard';
  if (!where) return;
  const panel = where === 'Cache' ? cache : dashboard;
  const current = panel.provider.getEntries().find(e => e.requestId === pick.entry.requestId);
  if (current) await reveal(panel, current);
}

export class SpaceWarning {
  private low = new Set<string>();
  check(root: string, free: number | undefined, minimum: number): boolean {
    if (minimum <= 0 || (free !== undefined && free >= minimum)) {
      this.low.delete(root);
      return false;
    }
    if (free === undefined || this.low.has(root)) return false;
    this.low.add(root);
    return true;
  }
}

async function freeSpace(root: string) {
  try {
    const stats = await fs.promises.statfs(root);
    if (stats.blocks > 0 && stats.bsize > 0 && stats.bavail >= 0) return stats.bavail * stats.bsize;
  } catch { /* Volume unavailable */ }
  return undefined;
}

async function storage(cache: Panel, root: string) {
  await cache.provider.ensureLoaded();
  const entries = cache.provider.getEntries().filter(e => e.cacheRoot === root);
  const free = await freeSpace(root);
  const total = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
  const rows: (vscode.QuickPickItem & { entry?: CacheEntry })[] = [];
  for (const group of groupByTitle(entries, 'size', 'desc')) {
    rows.push({ label: `${group.title} · ${group.description}`, kind: vscode.QuickPickItemKind.Separator });
    for (const entry of [...group.entries].sort((a, b) => b.sizeBytes - a.sizeBytes)) {
      rows.push({ entry, label: entry.label || entry.title, description: formatBytes(entry.sizeBytes),
        detail: `${entry.requestId} · ${dateOf(entry)}` });
    }
  }
  const pick = await vscode.window.showQuickPick(rows, {
    title: `Cache · ${formatBytes(total)} used · ${free === undefined ? 'Free space unknown' : formatBytes(free) + ' free on volume'}`,
    placeHolder: root + ' · Select a request to reveal it',
  });
  if (pick?.entry) await reveal(cache, pick.entry);
}

type Decode = (selection: string) => Promise<DecodedSelection>;

export function comparisonDocument(entry: CacheEntry, status: TransformStatus, decoded: DecodedSelection) {
  const prefix = decoded.language === 'jsonc' ? '//' : '#';
  const header = [`Dataset: ${status.did ?? 'unknown'}`, `Codegen: ${status.codegen ?? entry.codegen ?? 'unknown'}`,
    `Format: ${status.resultFormat ?? 'unknown'}`];
  if (decoded.warning || decoded.kind === 'unknown') header.push('Raw selection (decoding unavailable)');
  const body = header.map(line => `${prefix} ${line}`).join('\n') + '\n\n' + decoded.body;
  const ext = decoded.language === 'python' ? 'py' : decoded.language === 'jsonc' ? 'jsonc' : 'txt';
  return { body, ext };
}

export function registerWorkflows(context: vscode.ExtensionContext, cache: Panel, dashboard: Panel,
  config: () => ServiceXConfig, decode: Decode) {
  const command = (name: string, run: (...args: any[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand('servicex.' + name, async (...args) => {
      try { return await run(...args); }
      catch (error) { vscode.window.showErrorMessage(`ServiceX: ${(error as Error).message}`); }
    }));
  };
  command('loadMore', (backend: string, all = false) => dashboard.provider.loadMore(backend, all));
  command('findTransform', () => findTransform(cache, dashboard));
  command('lookup', async () => {
    const id = (await vscode.window.showInputBox({ prompt: 'Full ServiceX request ID',
      validateInput: s => /^[a-zA-Z0-9_-]+$/.test(s.trim()) ? undefined : 'Enter a request ID' }))?.trim();
    if (!id) return;
    const target = await vscode.window.showQuickPick(config().endpoints.map(endpoint => ({
      endpoint, label: endpoint.name,
    })), { title: `Look up ${id} on which backend?` });
    if (!target) return;
    const status = await readStatus(() => getServiceXApi(target.endpoint).getTransformStatus(id));
    const entry = dashboardEntry(status, target.endpoint.name);
    await dashboard.provider.getChildren();
    dashboard.provider.includeLookup(entry);
    await reveal(dashboard, entry);
  });
  command('exportSamples', () => exportSamples(cache.provider));
  for (const protect of [true, false]) {
    command(protect ? 'protect' : 'unprotect', async (item: RequestItem) => {
      if (item.entry.cacheRoot !== config().cachePath) throw new Error('Refresh the cache before changing protection.');
      await context.globalState.update(protectionKey(item.entry), protect || undefined);
      cache.provider.redraw();
    });
  }
  command('storage', () => storage(cache, config().cachePath));
  const warning = new SpaceWarning();
  const check = async () => {
    const minimum = vscode.workspace.getConfiguration('servicex').get<number>('minimumFreeSpaceGB', 0) * 1024 ** 3;
    let root: string;
    try { root = config().cachePath; } catch { return; }
    const free = minimum > 0 ? await freeSpace(root) : undefined;
    if (warning.check(root, free, minimum) && free !== undefined) {
      const action = await vscode.window.showWarningMessage(
        `ServiceX cache volume has ${formatBytes(free)} free at ${root}.`, 'View Storage');
      if (action) await storage(cache, root);
    }
  };
  const timer = setInterval(check, 60000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) }, cache.provider.onDidLoad(check),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('servicex.minimumFreeSpaceGB')) void check();
    }));

  // Use immutable virtual documents so comparison never touches workspace files.
  const docs = new Map<string, string>();
  const scheme = 'servicex-review';
  let serial = 0;
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent: uri => docs.get(uri.toString()),
  }), vscode.workspace.onDidCloseTextDocument(doc => docs.delete(doc.uri.toString())));
  function virtual(name: string, body: string) {
    const uri = vscode.Uri.from({ scheme, path: `/${++serial}/${name}` });
    docs.set(uri.toString(), body);
    return uri;
  }

  const endpointFor = (entry: CacheEntry) => {
    const backend = config().endpoints.find(e => e.name === entry.backend);
    if (!backend) throw new Error('Backend unavailable. Refresh the request first.');
    return backend;
  };
  async function query(entry: CacheEntry) {
    const endpoint = endpointFor(entry);
    const status = await readStatus(() => getServiceXApi(endpoint).getTransformStatus(entry.requestId));
    if (!status.selection?.trim()) throw new Error(`No query available for ${entry.requestId}.`);
    const decoded = await decode(status.selection);
    return comparisonDocument(entry, status, decoded);
  }
  let selected: CacheEntry | undefined;
  command('selectCompare', (item: RequestItem) => {
    selected = item.entry;
    vscode.window.setStatusBarMessage(`Selected ${selected.title} for comparison`, 4000);
  });
  command('compare', async (item: RequestItem) => {
    if (!selected) throw new Error('Choose Select for Comparison on the first request.');
    const left = selected, right = item.entry;
    const [a, b] = await Promise.all([query(left), query(right)]);
    const name = (e: CacheEntry) => `${e.backend} · ${e.title} (${e.requestId})`;
    await vscode.commands.executeCommand('vscode.diff', virtual('left.' + a.ext, a.body),
      virtual('right.' + b.ext, b.body), `${name(left)} ↔ ${name(right)}`);
  });

  command('failureDetails', async (item: RequestItem) => {
    const entry = item.entry;
    let endpoint;
    try { endpoint = endpointFor(entry); } catch { /* Keep local identifiers available offline. */ }
    const api = endpoint && getServiceXApi(endpoint);
    const remote = api && await readStatus(() => api.getTransformStatus(entry.requestId)).catch(() => undefined);
    const summary = failureSummary(entry, remote);
    const logs = safeLink(remote?.logUrl);
    const link = endpoint && safeLink(endpoint.endpoint.replace(/\/+$/, '') + '/transformation-request/' + encodeURIComponent(entry.requestId));
    const failures = api && remote && (remote.filesFailed || ['Bad Dataset', 'Fatal'].includes(remote.status))
      ? await api.getFailureRows(entry.requestId).catch(() => undefined) : undefined;
    const body = [summary, '', ...(failures?.length ? failures : ['No per-file failure information available.']),
      '', link ? 'Dashboard: ' + link : 'Dashboard link unavailable', logs ? 'Logs available via Open Logs' : 'No log link available'].join('\n');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(virtual('failures.txt', body)));
    const action = await vscode.window.showInformationMessage('ServiceX failure details', 'Copy Summary',
      ...(logs ? ['Open Logs'] : []), ...(link ? ['Open Dashboard'] : []));
    if (action === 'Copy Summary') await vscode.env.clipboard.writeText(summary);
    if (action === 'Open Logs' && logs) await vscode.env.openExternal(vscode.Uri.parse(logs));
    if (action === 'Open Dashboard' && link) await vscode.env.openExternal(vscode.Uri.parse(link));
  });
}
