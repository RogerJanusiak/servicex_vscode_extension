import * as vscode from 'vscode';
import { CacheEntry, CacheTreeProvider, formatBytes, isTerminalStatus } from './cacheTreeProvider';
import { outputPaths, scanDirectory } from './cacheDb';
import { pythonRepr } from './pythonRepr';
import { TransformStatus } from './serviceXApi';

export function entryKey(entry: CacheEntry): string {
  return JSON.stringify([entry.backend, entry.requestId]);
}

export function protectionKey(entry: CacheEntry): string {
  return 'servicex.protected.' + JSON.stringify([entry.cacheRoot, entry.requestId]);
}

export function dateOf(entry: CacheEntry): string {
  return entry.submitTime?.toLocaleString() ?? 'Date unknown';
}

export function safeLink(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* No usable link */ }
  return;
}

// A copied summary deliberately avoids free-form titles, logs, backend error
// messages, paths and URLs. Only show recognized lifecycle values.
export function failureSummary(entry: CacheEntry, remote?: TransformStatus): string {
  const status = remote && (isTerminalStatus(remote.status) ||
    ['Running', 'Submitted', 'Lookup', 'Pending Lookup'].includes(remote.status)) ? remote.status : 'Unknown';
  const known = remote && remote.countsKnown !== false;
  const identifier = (s?: string) => s && /^[\w.-]+$/.test(s) ? s : 'Unknown';
  return [
    `Request: ${identifier(entry.requestId)}`, `Backend: ${identifier(entry.backend)}`,
    `Status: ${remote ? status : 'Unavailable'}`,
    `Successful: ${known ? remote.filesCompleted : 'Unknown'}`,
    `Failed: ${known ? remote.filesFailed : 'Unknown'}`,
  ].join('\n');
}

export function manifestText(samples: Map<string, string[]>, python: boolean): string {
  const pairs = [...samples].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (!python) return JSON.stringify(Object.fromEntries(pairs), null, 2) + '\n';
  return '{\n' + pairs.map(([key, files]) =>
    `    ${pythonRepr(key)}: [${files.map(pythonRepr).join(', ')}]`
  ).join(',\n') + '\n}';
}

export async function exportSamples(provider: CacheTreeProvider) {
  await provider.ensureLoaded();
  const selected = await vscode.window.showQuickPick(provider.getEntries().map(entry => ({
    label: entry.title, description: entry.label, entry,
    detail: `${entry.requestId} · ${entry.downloadedFiles ?? 0} files · ${formatBytes(entry.sizeBytes)}`,
  })), { canPickMany: true, matchOnDetail: true, matchOnDescription: true, title: 'Select cached samples' });
  if (!selected?.length) return;
  const keys = new Map<string, CacheEntry>();
  for (const { entry } of selected) {
    let key = entry.title;
    if (keys.has(key)) {
      const unique = await vscode.window.showInputBox({
        prompt: `Choose a distinct key for ${entry.requestId}`,
        value: `${key}_${entry.requestId.slice(0, 8)}`,
        validateInput: text => !text.trim() || keys.has(text.trim()) ? 'Enter a unique sample name' : undefined,
      });
      if (!unique) return;
      key = unique.trim();
    }
    keys.set(key, entry);
  }
  const samples = new Map<string, string[]>();
  const excluded: string[] = [];
  const completed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: 'Verifying local outputs', cancellable: true,
  }, async (progress, token) => {
    for (const [key, entry] of keys) {
      if (token.isCancellationRequested) return false;
      progress.report({ message: key, increment: 100 / keys.size });
      const dir = entry.dataDir;
      const scan = dir && await scanDirectory(dir);
      const files = dir && scan ? outputPaths(dir, scan.files, entry.fileList).sort() : [];
      if (!scan || scan.unavailable || entry.stale || entry.status !== 'Complete' || entry.filesFailed ||
          !files.length || files.length !== entry.filesCompleted || entry.localWarning) excluded.push(key);
      else samples.set(key, files);
    }
    return !token.isCancellationRequested;
  });
  if (!completed) return;
  if (!samples.size) {
    vscode.window.showWarningMessage(`No complete local samples to export. Check ${excluded.join(', ')}.`);
    return;
  }
  if (excluded.length && await vscode.window.showWarningMessage(
    'Some samples are incomplete or unavailable.', { modal: true, detail: excluded.join('\n') },
    'Exclude and Continue') !== 'Exclude and Continue') return;
  const format = await vscode.window.showQuickPick(['Copy Python dictionary', 'Save JSON manifest'], {
    title: `Export ${samples.size} verified sample(s)`,
  });
  if (!format) return;
  if (format.startsWith('Copy')) {
    await vscode.env.clipboard.writeText(manifestText(samples, true));
    vscode.window.setStatusBarMessage('Copied verified samples', 3500);
  } else {
    const file = await vscode.window.showSaveDialog({ filters: { JSON: ['json'] }, saveLabel: 'Save manifest' });
    if (file) await vscode.workspace.fs.writeFile(file, Buffer.from(manifestText(samples, false)));
  }
}

export function previewCleanup(entries: CacheEntry[], provider: CacheTreeProvider): Promise<CacheEntry[]> {
  return new Promise(resolve => {
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { entry: CacheEntry }>();
    picker.canSelectMany = true;
    picker.matchOnDetail = true;
    picker.matchOnDescription = true;
    picker.placeholder = 'Deselect runs to keep. Enter reviews your selection. Escape cancels.';
    const visible = new Set(provider.filteredEntries().map(e => e.requestId));
    picker.items = entries.map(entry => ({
      entry, label: entry.title,
      description: [entry.label, formatBytes(entry.sizeBytes), visible.has(entry.requestId) ? '' : 'Hidden by filter']
        .filter(Boolean).join(' · '),
      detail: `${entry.status === 'Complete' ? 'Older completed run' : entry.status} · ${dateOf(entry)} · ${entry.requestId}`,
    }));
    const update = () => {
      const size = picker.selectedItems.reduce((n, i) => n + i.entry.sizeBytes, 0);
      picker.title = `Review cleanup · ${picker.selectedItems.length} selected · ${formatBytes(size)} reclaimable`;
    };
    picker.onDidChangeSelection(update);
    picker.selectedItems = picker.items;
    update();
    picker.onDidAccept(() => {
      resolve(picker.selectedItems.map(i => i.entry));
      picker.hide();
    });
    picker.onDidHide(() => { resolve([]); picker.dispose(); });
    picker.show();
  });
}
