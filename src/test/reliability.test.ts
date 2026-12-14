import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CacheTreeProvider, DASHBOARD_SOURCE, RequestItem, buildRequestDetails, computeCleanPlan,
  downloadProgress, getServiceXApi,
} from '../cacheTreeProvider';
import { DEFAULT_ENDPOINT, fakeStatus, makeEntry, restoreStubs, stub, stubCacheRecords, stubConfig } from './testUtils';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

suite('Cache and dashboard reliability', () => {
  teardown(restoreStubs);

  test('cleanup never uses an incomplete run as either victim or replacement', () => {
    const good = makeEntry({ requestId: 'good', submitTime: new Date(2) });
    for (const time of [1, 3]) {
      for (const patch of [{ awaitingDownload: true }, { localWarning: 'offline' }, { filesFailed: 1 },
        { downloadedFiles: 0 }, { stale: true }]) {
        const partial = makeEntry({ ...patch, submitTime: new Date(time) });
        assert.deepStrictEqual(computeCleanPlan([good, partial]), []);
      }
    }
    const bad = makeEntry({ status: 'Bad Dataset' });
    assert.deepStrictEqual(computeCleanPlan([good, bad]), [bad]);
  });

  test('a failed partial result does not imply an active download', async () => {
    const remote = makeEntry({ files: 5, filesCompleted: 3, filesFailed: 2 });
    const progress = await downloadProgress({}, undefined, remote);
    assert.strictEqual(progress.awaitingDownload, false);
    assert.strictEqual(new RequestItem({ ...remote, ...progress }).label, 'Complete with failures');
  });

  test('distinguishes missing outputs, unavailable storage and signed URLs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-files-'));
    const record = { data_dir: dir, file_list: ['a.root', 'b.root', 'c.root'] };
    const remote = makeEntry({ files: 3, filesCompleted: 3 });
    try {
      for (const name of ['a.root', 'b.root.part', 'other.root']) fs.writeFileSync(path.join(dir, name), 'x');
      const result = await downloadProgress(record, dir, remote);
      assert.strictEqual(result.downloadedFiles, 1);
      assert.match(result.localWarning!, /Missing local outputs: 2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const missing = await downloadProgress(record, dir, remote);
    assert.match(missing.localWarning!, /unavailable/);
    assert.strictEqual(missing.downloadedFiles, 0);
    const links = await downloadProgress({ signed_url_list: ['url'] }, dir, remote);
    assert.match(links.localWarning!, /Signed URLs/);
    assert.strictEqual(links.awaitingDownload, false);
  });

  test('overlapping reads share one bounded queue', async () => {
    stubConfig();
    stubCacheRecords(Array.from({ length: 50 }, (_, i) => ({ request_id: String(i) })));
    let calls = 0, busy = 0, peak = 0;
    stub(getServiceXApi(DEFAULT_ENDPOINT), 'getTransformStatus', async (requestId: string) => {
      calls++;
      peak = Math.max(peak, ++busy);
      await new Promise(resolve => setImmediate(resolve));
      busy--;
      return fakeStatus({ requestId });
    });
    const provider = new CacheTreeProvider();
    await Promise.all([provider.getChildren(), provider.ensureLoaded()]);
    assert.strictEqual(calls, 50);
    assert.ok(peak > 0 && peak <= 8);
    assert.strictEqual(provider.getEntries().length, 50);
  });

  test('superseded loads stop taking new jobs', async () => {
    stubConfig();
    stubCacheRecords(Array.from({ length: 40 }, (_, i) => ({ request_id: String(i) })));
    const pending = gate();
    let calls = 0;
    stub(getServiceXApi(DEFAULT_ENDPOINT), 'getTransformStatus', async (requestId: string) => {
      calls++;
      await pending.wait;
      return fakeStatus({ requestId });
    });
    const provider = new CacheTreeProvider();
    const old = provider.getChildren();
    provider.refresh();
    stubCacheRecords([]);
    pending.release();
    await Promise.all([old, provider.ensureLoaded()]);
    assert.ok(calls <= 8);
    assert.deepStrictEqual(provider.getEntries(), []);
  });

  test('updates preview rows individually and preserves edits until the last result', async () => {
    stubConfig();
    stubCacheRecords([{ request_id: 'a' }, { request_id: 'b' }]);
    const a = gate(), b = gate();
    stub(getServiceXApi(DEFAULT_ENDPOINT), 'getTransformStatus', async (requestId: string) => {
      await (requestId === 'a' ? a : b).wait;
      return fakeStatus({ requestId, status: 'Running' });
    });
    const provider = new CacheTreeProvider();
    await provider.getChildren();
    provider.updateEntry('a', { label: 'keep' });
    const changed = new Promise<void>(resolve => {
      const subscription = provider.onDidChangeTreeData(() => { subscription.dispose(); resolve(); });
    });
    a.release();
    await changed;
    assert.deepStrictEqual(provider.getEntries().map(e => e.status), ['Running', 'Checking status…']);
    b.release();
    await provider.ensureLoaded();
    assert.strictEqual(provider.getEntries()[0].label, 'keep');
  });

  test('refresh errors persist across reads until a successful load', async () => {
    let failed = false;
    const provider = new CacheTreeProvider({
      ...DASHBOARD_SOURCE,
      fetchEntries: async () => {
        if (failed) throw new Error('invalid config');
        return { entries: [makeEntry()] };
      },
    });
    await provider.ensureLoaded();
    failed = true;
    provider.refresh();
    for (let n = 0; n < 2; n++) {
      assert.match(String((await provider.getChildren())[0].label), /invalid config/);
      assert.strictEqual(provider.getEntries().length, 0);
    }
    failed = false;
    provider.refresh();
    await provider.ensureLoaded();
    assert.strictEqual(provider.getEntries().length, 1);
  });

  test('a stale dashboard row cannot offer cancellation or live progress', async () => {
    const row = makeEntry({ stale: true, status: 'Status unavailable' });
    const provider = new CacheTreeProvider({ ...DASHBOARD_SOURCE, fetchEntries: async () => ({ entries: [row] }) });
    const [item] = await provider.getChildren();
    assert.strictEqual(item.contextValue, 'servicexDashboardRequest');
    assert.ok(!buildRequestDetails(row).some(detail => String(detail.label).startsWith('Progress:')));
  });

  test('details render before size and share a single pending lookup', async () => {
    const pending = gate();
    let calls = 0;
    const provider = new CacheTreeProvider({
      ...DASHBOARD_SOURCE,
      fetchEntries: async () => ({ entries: [makeEntry()] }),
      fetchTransformSize: async () => { calls++; await pending.wait; return 500; },
    });
    const [item] = await provider.getChildren();
    const rows = await provider.getChildren(item);
    assert.ok(rows.some(e => String(e.label).startsWith('Request ID:')));
    await provider.getChildren(item);
    const changed = new Promise<void>(resolve => {
      const listener = provider.onDidChangeTreeData(node => {
        assert.strictEqual(node, item);
        listener.dispose();
        resolve();
      });
    });
    pending.release();
    await changed;
    assert.ok((await provider.getChildren(item)).some(e => e.label === 'Size: 500 B'));
    assert.strictEqual(calls, 1);
  });
});
