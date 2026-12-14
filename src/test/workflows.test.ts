import * as assert from 'assert';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import { CacheTreeProvider, DASHBOARD_SOURCE, RequestItem, TitleGroupItem,
  computeCleanPlan, getServiceXApi } from '../cacheTreeProvider';
import { exportSamples, failureSummary, manifestText, protectionKey, safeLink } from '../workflowTools';
import { monitor, outcome, TransferMeter } from '../monitor';
import { Panel, SpaceWarning, comparisonDocument } from '../workflows';
import { DEFAULT_ENDPOINT, fakeStatus, makeEntry, restoreStubs, stub, stubConfig, stubServiceXApi } from './testUtils';

suite('ServiceX workflows', () => {
  teardown(restoreStubs);

  test('a local watch waits past backend completion and distinguishes failure outcomes', () => {
    const active = makeEntry({ awaitingDownload: true, downloadedFiles: 0 });
    assert.strictEqual(outcome(active, 'local'), undefined);
    assert.match(outcome(active, 'backend')!, /Backend/);
    assert.match(outcome(makeEntry({ downloadedFiles: 1 }), 'local')!, /Local/);
    assert.match(outcome(makeEntry({ filesFailed: 2 }), 'local')!, /2 failed/);
    assert.match(outcome(makeEntry({ status: 'Canceled' }), 'backend')!, /canceled/);
    for (const status of ['Bad Dataset', 'Fatal']) assert.match(outcome(makeEntry({ status }), 'local')!, /failed/);
    assert.match(outcome(makeEntry({ stale: true }), 'local')!, /unavailable/);
  });

  test('expanded rows and a watch share polling and emit a single terminal notification', async () => {
    stubConfig();
    const disposables: vscode.Disposable[] = [];
    const context = { subscriptions: disposables, globalState: { get: () => false } } as unknown as vscode.ExtensionContext;
    const commands = new Map<string, (...args: any[]) => any>();
    const capture: typeof vscode.commands.registerCommand = (name, handler) => {
      commands.set(name, handler);
      return new vscode.Disposable(() => commands.delete(name));
    };
    const makePanel = async (local: boolean) => {
      const expand = new vscode.EventEmitter<{ element: RequestItem }>();
      const collapse = new vscode.EventEmitter<{ element: RequestItem }>();
      disposables.push(expand, collapse);
      const provider = new CacheTreeProvider({ ...DASHBOARD_SOURCE, fetchEntries: async () => ({
        entries: [makeEntry({ backend: 'default', status: 'Running', cacheRoot: local ? '/fake/cache' : undefined })],
      }) });
      const [item] = await provider.getChildren() as RequestItem[];
      const view = { onDidExpandElement: expand.event, onDidCollapseElement: collapse.event } as Panel['view'];
      return { provider, view, updateFilters: () => {}, expand, collapse, item };
    };
    const cache = await makePanel(true), dashboard = await makePanel(false);
    const notifications: string[] = [];
    stub(vscode.window, 'showInformationMessage', async (message: string) => { notifications.push(message); });
    let calls = 0;
    stub(getServiceXApi(DEFAULT_ENDPOINT), 'getTransformStatus', async () => {
      calls++;
      return fakeStatus({ status: 'Complete', filesCompleted: 0 });
    });
    try {
      const tick = monitor(context, cache, dashboard, () => ({
        endpoints: [DEFAULT_ENDPOINT], cachePath: '/fake/cache', configFile: '/fake/config',
      }), capture);
      cache.expand.fire({ element: cache.item });
      dashboard.expand.fire({ element: dashboard.item });
      await commands.get('servicex.watch')!(dashboard.item);
      cache.collapse.fire({ element: cache.item });
      dashboard.collapse.fire({ element: dashboard.item });
      await new Promise(resolve => setImmediate(resolve));
      tick();
      tick();
      assert.strictEqual(calls, 1);
      assert.strictEqual(notifications.length, 1);
      assert.match(notifications[0], /Backend transform complete/);
      assert.strictEqual(dashboard.provider.getEntries()[0].watching, false);
    } finally {
      disposables.forEach(d => d.dispose());
    }
  });

  test('ETA needs a final byte total and three stable advances and resets on pause or decrease', () => {
    const meter = new TransferMeter();
    const sample = (bytes: number, seconds: number) => meter.sample(bytes, seconds * 1000).join(' ');
    sample(0, 0);
    sample(10, 1);
    sample(19, 2);
    assert.doesNotMatch(sample(30, 3), /Estimated/);
    meter.total = 100;
    assert.match(sample(40, 4), /Remaining: 60 B.*Estimated time left: 0m 6s/);
    assert.match(sample(40, 5), /idle/);
    assert.doesNotMatch(sample(45, 6), /Estimated/);
    assert.doesNotMatch(sample(25, 7), /Estimated/);
    assert.doesNotMatch(sample(120, 8), /Remaining|Estimated/);
  });

  test('space warnings only fire on entering low space and tolerate unavailable volumes', () => {
    const alert = new SpaceWarning();
    assert.ok(!alert.check('a', undefined, 100));
    assert.ok(alert.check('a', 99, 100));
    assert.ok(!alert.check('a', 30, 100));
    assert.ok(alert.check('b', 30, 100));
    assert.ok(!alert.check('a', 150, 100));
    assert.ok(alert.check('a', 5, 100));
    assert.ok(!alert.check('a', 0, 0));
  });

  test('protection is scoped by cache root and independent of labels and cleanup reason', () => {
    const old = makeEntry({ submitTime: new Date(1), protected: true, cacheRoot: 'a' });
    const latest = makeEntry({ requestId: 'new', submitTime: new Date(2) });
    assert.deepStrictEqual(computeCleanPlan([latest, old, makeEntry({ status: 'Fatal', protected: true })]), []);
    assert.notStrictEqual(protectionKey(old), protectionKey({ ...old, cacheRoot: 'b' }));
    assert.strictEqual(protectionKey(old), protectionKey({ ...old, label: 'new label' }));
    assert.match(new RequestItem(old).contextValue!, /protected/);
  });

  for (const count of [0, 30, 31, 65]) {
    test(`history pages ${count} results with equal timestamps without fetching again`, async () => {
      stubConfig();
      const rows = Array.from({ length: count }, (_, i) => fakeStatus({
        requestId: 'id' + i, title: 'same', submitTime: new Date(1),
      }));
      let calls = 0;
      stub(getServiceXApi(DEFAULT_ENDPOINT), 'getAllTransforms', async () => {
        calls++;
        return rows.length ? [...rows, rows[0]] : [];
      });
      const provider = new CacheTreeProvider(DASHBOARD_SOURCE);
      const initial = await provider.getChildren();
      assert.strictEqual(initial.filter(row => row instanceof RequestItem).length, Math.min(30, count));
      assert.strictEqual(provider.getEntries().length, count);
      provider.loadMore('default');
      assert.strictEqual(provider.filteredEntries().length, Math.min(count, 60));
      provider.loadMore('default', true);
      assert.strictEqual(provider.filteredEntries().length, count);
      assert.strictEqual(calls, 1);
      rows.unshift(fakeStatus({ requestId: 'latest', submitTime: new Date(2) }));
      provider.refresh();
      await provider.ensureLoaded();
      assert.strictEqual(provider.filteredEntries().length, count + 1);
    });
  }

  test('search can reveal one older request under the correct group and backend', async () => {
    const second = { name: 'other', endpoint: 'https://other.example.org' };
    stubConfig([DEFAULT_ENDPOINT, second]);
    const rows = Array.from({ length: 42 }, (_, i) => fakeStatus({ requestId: 'id' + i, title: 'same' }));
    stubServiceXApi({}, { [DEFAULT_ENDPOINT.endpoint]: rows,
      [second.endpoint]: rows.map(r => ({ ...r, requestId: 'other-' + r.requestId })) });
    const provider = new CacheTreeProvider(DASHBOARD_SOURCE);
    provider.setGroupingEnabled(true);
    await provider.ensureLoaded();
    const target = provider.getEntries()[41];
    const item = (await provider.locate(target))!;
    assert.strictEqual(item.entry.requestId, target.requestId);
    const parent = provider.getParent(item)!;
    assert.ok(parent instanceof TitleGroupItem);
    assert.strictEqual(provider.getParent(parent)?.label, 'default');
    assert.strictEqual(provider.filteredEntries().filter(e => e.backend === 'other').length, 30);
    provider.setStatusFilter(new Set(['Running']));
    assert.strictEqual(await provider.locate(target), undefined);
  });

  test('query comparison ignores incidental IDs and identifies raw fallback and format changes', () => {
    const entry = makeEntry();
    const status = fakeStatus({ did: 'sample', resultFormat: 'parquet' });
    const json = { kind: 'json' as const, language: 'jsonc', body: '{"id":9007199254740993}' };
    const left = comparisonDocument(entry, status, json);
    const right = comparisonDocument(makeEntry({ requestId: 'different' }), status, json);
    assert.deepStrictEqual(left, right);
    assert.ok(left.body.endsWith(json.body));
    assert.notStrictEqual(left.body, comparisonDocument(entry, status, { ...json, body: '{}' }).body);
    assert.notStrictEqual(left.body, comparisonDocument(entry, { ...status, resultFormat: 'root' }, json).body);
    const raw = comparisonDocument(entry, status,
      { kind: 'qastle', language: 'plaintext', warning: 'unavailable', body: '(call)' });
    assert.strictEqual(raw.ext, 'txt');
    assert.match(raw.body, /Raw selection/);
  });

  test('failure summaries exclude URLs, arbitrary errors, credentials and local paths', () => {
    const entry = makeEntry({ backend: 'facility', dataDir: '/home/local', title: 'secret' });
    const summary = failureSummary(entry, fakeStatus({ status: 'Fatal', filesFailed: 1,
      selection: 'private', logUrl: 'https://site.example/path?token=abc' }));
    assert.match(summary, /Fatal/);
    assert.match(summary, /Failed: 1/);
    assert.doesNotMatch(summary, /secret|private|token|home|https/);
    assert.match(failureSummary(entry), /Successful: Unknown/);
    assert.strictEqual(safeLink('file:///local'), undefined);
    assert.strictEqual(safeLink('https://user:pass@site.example/'), undefined);
    assert.strictEqual(safeLink('https://site.example/log'), 'https://site.example/log');
  });

  test('multi-sample export asks for duplicate keys and excludes partial files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-samples-'));
    try {
      const file = path.join(dir, 'one.root');
      fs.writeFileSync(file, 'x');
      fs.writeFileSync(file + '.part', 'x');
      const entries = ['1', '2'].map(requestId => makeEntry({ requestId, dataDir: dir, title: 'sample' }));
      entries.push(makeEntry({ title: 'incomplete', status: 'Running', dataDir: dir }));
      const provider = new CacheTreeProvider({ ...DASHBOARD_SOURCE, fetchEntries: async () => ({ entries }) });
      stub(vscode.window, 'showQuickPick', async (items: any[]) => typeof items[0] === 'string' ? items[0] : items);
      stub(vscode.window, 'showInputBox', async () => 'second');
      let excluded = '';
      stub(vscode.window, 'showWarningMessage', async (_: string, options: { detail: string }) => {
        excluded = options.detail;
        return 'Exclude and Continue';
      });
      stub(vscode.window, 'setStatusBarMessage', () => undefined);
      const old = await vscode.env.clipboard.readText();
      try {
        await exportSamples(provider);
        assert.strictEqual(excluded, 'incomplete');
        assert.strictEqual(await vscode.env.clipboard.readText(),
          manifestText(new Map([['sample', [file]], ['second', [file]]]), true));
      } finally {
        await vscode.env.clipboard.writeText(old);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('export keeps Unicode, quotes, Windows paths and distinct keys', () => {
    const samples = new Map([['Ω', ["C:\\data\\a'b.root"]], ['a', ['/x.root']]]);
    const python = manifestText(samples, true);
    assert.ok(python.indexOf("'a'") < python.indexOf("'Ω'"));
    assert.ok(python.includes('C:\\\\data\\\\'));
    assert.deepStrictEqual(JSON.parse(manifestText(samples, false)), Object.fromEntries(samples));
  });
});
