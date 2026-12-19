import * as vscode from 'vscode';
import * as path from 'path';
import { CacheEntry, RequestItem, downloadProgress, formatBytes, getServiceXApi, isTerminalStatus } from './cacheTreeProvider';
import { readCacheRecords } from './cacheDb';
import { readStatus, statusFailure } from './statusRetry';
import { ServiceXConfig } from './config';
import { entryKey, protectionKey } from './workflowTools';
import { Panel, reveal } from './workflows';

export class TransferMeter {
  private previous?: { bytes: number; at: number };
  private lastChange?: number;
  private rates: number[] = [];
  total?: number;
  checkedAt?: number;

  sample(bytes: number, now: number): string[] {
    const before = this.previous;
    this.previous = { bytes, at: now };
    if (!before || now <= before.at || bytes < before.bytes || now - before.at > 30000) {
      this.rates = [];
      this.lastChange = undefined;
    } else if (bytes > before.bytes) {
      this.rates.push((bytes - before.bytes) * 1000 / (now - before.at));
      this.rates = this.rates.slice(-4);
      this.lastChange = now;
    } else {
      this.rates = [];
    }
    const rate = this.rates.reduce((a, b) => a + b, 0) / this.rates.length;
    const lines = [this.rates.length ? `Recent download rate: ${formatBytes(rate)}/s` :
      before && bytes === before.bytes ? 'Download idle' : 'Measuring download speed…'];
    if (this.lastChange !== undefined) lines.push('Last progress: ' + new Date(this.lastChange).toLocaleTimeString());
    if (this.total !== undefined && bytes < this.total) {
      const left = this.total - bytes;
      lines.push(`Remaining: ${formatBytes(left)}`);
      if (this.rates.length >= 3 && Math.max(...this.rates) <= 2 * Math.min(...this.rates)) {
        const seconds = Math.ceil(left / rate);
        lines.push(`Estimated time left: ${Math.floor(seconds / 60)}m ${seconds % 60}s`);
      }
    }
    return lines;
  }
}

type Goal = 'local' | 'backend';
export function outcome(entry: CacheEntry, goal: Goal): string | undefined {
  if (entry.stale) return 'Status unavailable. Monitoring stopped';
  if (!isTerminalStatus(entry.status)) return;
  if (entry.status === 'Canceled') return 'Transform canceled';
  if (entry.status !== 'Complete') return `Transform failed (${entry.status})`;
  if (entry.filesFailed) return `Completed with ${entry.filesFailed} failed files`;
  if (goal === 'backend') return 'Backend transform complete';
  if (entry.localWarning) return entry.localWarning;
  if (!entry.awaitingDownload && entry.downloadedFiles === entry.filesCompleted) return 'Local downloads complete';
}

interface Watch { panel: Panel; entry: CacheEntry; goal: Goal }
interface Target { panel: Panel; entry: CacheEntry }

// One scheduler for both panels. Collapsing a row removes only the expansion
// subscription. An explicit watch survives until stopped or resolved.
export function monitor(context: vscode.ExtensionContext, cache: Panel, dashboard: Panel, config: () => ServiceXConfig,
  register = vscode.commands.registerCommand) {
  const watches = new Map<string, Watch>();
  const meters = new Map<string, TransferMeter>();
  const busy = new Set<string>();
  const expanded = new Map<Panel, Set<string>>();
  const panels = [cache, dashboard];
  let disposed = false;
  for (const panel of panels) {
    const ids = new Set<string>();
    expanded.set(panel, ids);
    panel.provider.decorate = entry => {
      entry.watching = watches.has(entryKey(entry));
      if (panel === cache) entry.protected = context.globalState.get(protectionKey(entry), false);
    };
    context.subscriptions.push(panel.view.onDidExpandElement(({ element }) => {
      if (element instanceof RequestItem) ids.add(element.entry.requestId);
    }), panel.view.onDidCollapseElement(({ element }) => {
      if (element instanceof RequestItem) ids.delete(element.entry.requestId);
    }));
  }
  const redraw = () => panels.forEach(panel => panel.provider.redraw());
  function finish(key: string, result: string) {
    const watch = watches.get(key);
    if (!watch) return;
    watches.delete(key);
    redraw();
    void vscode.window.showInformationMessage(`${watch.entry.title} · ${result}`, 'Reveal Request')
      .then(choice => { if (choice) void reveal(watch.panel, watch.entry); });
  }

  async function poll(key: string, targets: Target[]) {
    if (busy.has(key)) return;
    busy.add(key);
    const { entry } = targets[0];
    const current = (t: Target) => t.panel.provider.getEntries().includes(t.entry);
    const active = () => !disposed && targets.some(t => current(t) &&
      (watches.has(key) || expanded.get(t.panel)?.has(t.entry.requestId)));
    try {
      const settings = config();
      const endpoint = settings.endpoints.find(e => e.name === entry.backend);
      if (!endpoint) throw new Error('Backend no longer configured');
      const api = getServiceXApi(endpoint);
      const remote = await readStatus(() => api.getTransformStatus(entry.requestId), active);
      if (!active()) return;
      const patch = {
        status: remote.status, submitTime: remote.submitTime, finishTime: remote.finishTime,
        files: remote.files, filesCompleted: remote.filesCompleted, filesFailed: remote.filesFailed,
      };
      for (const t of targets) {
        if (!current(t)) continue;
        const update: Partial<CacheEntry> = { ...patch };
        if (t.panel === cache) {
          if (t.entry.cacheRoot !== settings.cachePath) throw new Error('Cache changed. Refresh required.');
          const local = remote.status === 'Complete'
            ? readCacheRecords(settings.cachePath).records.find(r => r.request_id === entry.requestId && r.status !== 'SUBMITTED')
            : undefined;
          const dir = typeof local?.data_dir === 'string' && path.isAbsolute(local.data_dir) ? local.data_dir : t.entry.dataDir;
          const progress = await downloadProgress(local ?? {}, dir, remote);
          Object.assign(update, progress);
          const meter = meters.get(key) ?? new TransferMeter();
          meters.set(key, meter);
          const now = Date.now();
          if (progress.awaitingDownload && meter.total === undefined &&
              (meter.checkedAt === undefined || now - meter.checkedAt > 60000)) {
            meter.checkedAt = now;
            void api.getTransformSize(entry.requestId, remote.filesCompleted)
              .then(bytes => { meter.total = bytes; }).catch(() => undefined);
          }
          update.transferDetails = progress.awaitingDownload || !isTerminalStatus(remote.status)
            ? meter.sample(progress.sizeBytes, now) : undefined;
        }
        if (!disposed && current(t)) {
          t.panel.provider.updateEntry(entry.requestId, update);
          const watch = watches.get(key);
          if (watch?.panel === t.panel) {
            const result = outcome({ ...t.entry, ...update }, watch.goal);
            if (result) finish(key, result);
          }
        }
      }
    } catch (error) {
      if (!active()) return;
      for (const t of targets) {
        if (current(t)) t.panel.provider.updateEntry(entry.requestId, {
          status: statusFailure(error), stale: true, awaitingDownload: false, transferDetails: undefined,
        });
      }
      finish(key, 'Status check failed. Monitoring stopped');
    } finally {
      busy.delete(key);
    }
  }

  function tick() {
    const jobs = new Map<string, Target[]>();
    for (const panel of panels) {
      const ids = expanded.get(panel)!;
      if (!ids.size && !watches.size) continue;
      for (const entry of panel.provider.getEntries()) {
        if (entry.checking || !entry.backend) continue;
        const key = entryKey(entry);
        const watch = watches.get(key);
        const watched = watch?.panel === panel;
        if (watched) {
          const result = outcome(entry, watch.goal);
          if (result) finish(key, result);
        }
        if (entry.stale || (isTerminalStatus(entry.status) && !entry.awaitingDownload)) continue;
        if (!ids.has(entry.requestId) && !(watched && watches.has(key))) continue;
        const list = jobs.get(key) ?? [];
        list.push({ panel, entry });
        jobs.set(key, list);
      }
    }
    for (const [key, watch] of watches) {
      const provider = watch.panel.provider;
      if (!provider.hasSnapshot) continue; // Refresh in flight
      const row = provider.getEntries().find(e => e.requestId === watch.entry.requestId);
      if (!row || row.stale || (!row.checking && entryKey(row) !== key)) {
        finish(key, 'Request no longer available. Monitoring stopped');
      }
    }
    for (const key of meters.keys()) if (!jobs.has(key)) meters.delete(key);
    for (const [key, targets] of jobs) void poll(key, targets);
  }

  const timer = setInterval(tick, 5000);
  context.subscriptions.push(
    register('servicex.watch', async (item: RequestItem) => {
      const entry = item.entry;
      if (!entry.backend || entry.stale) {
        vscode.window.showInformationMessage('Refresh to resolve the backend before watching.');
        return;
      }
      const panel = entry.cacheRoot ? cache : dashboard;
      const choice = panel === cache ? await vscode.window.showQuickPick(
        ['Local download completion', 'Backend completion'], { title: `Watch ${entry.title}` }) : 'Backend completion';
      if (!choice) return;
      const goal = choice.startsWith('Local') ? 'local' : 'backend';
      const key = entryKey(entry);
      watches.set(key, { entry, panel, goal });
      redraw();
      tick();
    }),
    register('servicex.stopWatch', (item: RequestItem) => {
      watches.delete(entryKey(item.entry));
      redraw();
    }),
    { dispose() { disposed = true; clearInterval(timer); watches.clear(); } }
  );
  return tick;
}
