import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  readCacheRecords,
  completedRecords,
  submittedRecords,
  deleteCacheRecords,
  scanDirectory,
  listCacheDirectories,
  readLabels,
  setLabel,
} from '../cacheDb';

async function deleteCacheRecord(root: string, id: string) {
  return (await deleteCacheRecords(root, [id], false)).removed === 1;
}

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'servicex-cachedb-test-'));
}

/** Builds a cache_path with a .servicex/db.json matching the real TinyDB
 *  on-disk shape, plus a real directory+file per completed record so
 *  deletion can be verified against actual filesystem state. */
function buildFixture(
  cachePath: string,
  records: Record<string, Record<string, unknown>>
): void {
  fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
  for (const rec of Object.values(records)) {
    if (rec.data_dir) {
      fs.mkdirSync(rec.data_dir as string, { recursive: true });
      fs.writeFileSync(path.join(rec.data_dir as string, 'file.root'), 'dummy');
    }
  }
  fs.writeFileSync(
    path.join(cachePath, '.servicex', 'db.json'),
    JSON.stringify({ _default: records })
  );
}

suite('cacheDb.ts', () => {
  let root: string;
  let cachePath: string;

  setup(() => {
    root = mkTmpDir();
    cachePath = path.join(root, 'cache');
  });

  teardown(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('bulk cleanup preserves labels on request and never deletes unrelated directories', async () => {
    buildFixture(cachePath, { 1: { request_id: 'a' }, 2: { request_id: 'b' } });
    const unrelated = path.join(cachePath, 'notes');
    fs.mkdirSync(unrelated);
    setLabel(cachePath, 'a', 'keep');
    const result = await deleteCacheRecords(cachePath, ['a', 'b', 'notes'], true);
    assert.deepStrictEqual(result, { removed: 2, failed: ['notes'] });
    assert.ok(fs.existsSync(unrelated));
    assert.deepStrictEqual(readLabels(cachePath), { a: 'keep' });
    assert.strictEqual(readCacheRecords(cachePath).records.length, 0);
  });

  test('a truncated database blocks deletion before any directory changes', async () => {
    const dir = path.join(cachePath, 'a');
    buildFixture(cachePath, { 1: { request_id: 'a', data_dir: dir } });
    const file = path.join(cachePath, '.servicex', 'db.json');
    const broken = '{"_default":{"1":{"request_id":"a"},"2":{';
    fs.writeFileSync(file, broken);
    await assert.rejects(deleteCacheRecords(cachePath, ['a'], false), /repair/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), broken);
    assert.ok(fs.existsSync(dir));
  });

  test('a mixed batch leaves failed records intact and preserves other tables', async () => {
    buildFixture(cachePath, {});
    const file = path.join(cachePath, '.servicex', 'db.json');
    const outside = path.join(root, 'other');
    fs.mkdirSync(outside);
    const unsafe = { request_id: 'b', data_dir: outside };
    fs.writeFileSync(file, JSON.stringify({ _default: { 1: { request_id: 'a' }, 2: unsafe }, extra: { x: 1 } }));
    const result = await deleteCacheRecords(cachePath, ['a', 'b'], false);
    assert.deepStrictEqual(result, { removed: 1, failed: ['b'] });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { _default: { 2: unsafe }, extra: { x: 1 } });
    assert.ok(fs.existsSync(outside));
  });

  test('readCacheRecords returns [] when there is no db.json yet', () => {
    assert.deepStrictEqual(readCacheRecords(cachePath), { records: [], corrupted: 0 });
  });

  test('readCacheRecords reads every record out of the default table', () => {
    buildFixture(cachePath, {
      '1': { request_id: 'a', title: 'A', status: 'COMPLETE' },
      '2': { request_id: 'b', title: 'B', status: 'SUBMITTED' },
    });

    const { records, corrupted } = readCacheRecords(cachePath);

    assert.strictEqual(corrupted, 0);
    assert.strictEqual(records.length, 2);
    assert.deepStrictEqual(
      records.map((r) => r.request_id).sort(),
      ['a', 'b']
    );
  });

  test('readCacheRecords recovers the intact records when db.json is truncated mid-write', () => {
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    const full = JSON.stringify({
      _default: {
        '1': { request_id: 'a', title: 'A', status: 'COMPLETE' },
        '2': { request_id: 'b', title: 'B', status: 'COMPLETE' },
        '3': { request_id: 'c', title: 'C', status: 'COMPLETE' },
      },
    });
    // Simulate a process killed partway through writing the last record.
    const cut = full.slice(0, full.lastIndexOf('"c"') + 3);
    fs.writeFileSync(path.join(cachePath, '.servicex', 'db.json'), cut);

    const { records, corrupted } = readCacheRecords(cachePath);

    assert.strictEqual(corrupted, 1);
    assert.deepStrictEqual(
      records.map((r) => r.request_id).sort(),
      ['a', 'b']
    );
  });

  test('readCacheRecords returns everything recoverable even when nothing is fully intact', () => {
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    fs.writeFileSync(path.join(cachePath, '.servicex', 'db.json'), '{"_default": {"1": {"request');

    const { records, corrupted } = readCacheRecords(cachePath);

    assert.deepStrictEqual(records, []);
    assert.strictEqual(corrupted, 1);
  });

  test('readCacheRecords treats an empty db.json as an empty cache, not corruption', () => {
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    fs.writeFileSync(path.join(cachePath, '.servicex', 'db.json'), '');

    assert.deepStrictEqual(readCacheRecords(cachePath), { records: [], corrupted: 0 });
  });

  test('completedRecords excludes SUBMITTED records', () => {
    const records = [
      { request_id: 'a', status: 'COMPLETE' },
      { request_id: 'b', status: 'SUBMITTED' },
      { request_id: 'c', status: 'CANCELED' },
    ];

    assert.deepStrictEqual(
      completedRecords(records).map((r) => r.request_id),
      ['a', 'c']
    );
  });

  test('submittedRecords includes only SUBMITTED records', () => {
    const records = [
      { request_id: 'a', status: 'COMPLETE' },
      { request_id: 'b', status: 'SUBMITTED' },
    ];

    assert.deepStrictEqual(
      submittedRecords(records).map((r) => r.request_id),
      ['b']
    );
  });

  test('deleteCacheRecord removes the matching directory and db record, leaves others alone', async () => {
    const dirA = path.join(cachePath, 'req-a');
    const dirB = path.join(cachePath, 'req-b');
    buildFixture(cachePath, {
      '1': { request_id: 'req-a', title: 'A', status: 'COMPLETE', data_dir: dirA },
      '2': { request_id: 'req-b', title: 'B', status: 'COMPLETE', data_dir: dirB },
    });

    const deleted = await deleteCacheRecord(cachePath, 'req-a');

    assert.strictEqual(deleted, true);
    assert.strictEqual(fs.existsSync(dirA), false);
    assert.strictEqual(fs.existsSync(dirB), true);

    const remaining = readCacheRecords(cachePath).records;
    assert.deepStrictEqual(
      remaining.map((r) => r.request_id),
      ['req-b']
    );
  });

  test('deleteCacheRecord handles a SUBMITTED record with no data_dir gracefully', async () => {
    buildFixture(cachePath, {
      '1': { request_id: 'req-a', title: 'A', status: 'SUBMITTED' },
    });

    const deleted = await deleteCacheRecord(cachePath, 'req-a');

    assert.strictEqual(deleted, true);
    assert.deepStrictEqual(readCacheRecords(cachePath), { records: [], corrupted: 0 });
  });

  test('deleteCacheRecord returns false when the request is not cached', async () => {
    buildFixture(cachePath, {
      '1': { request_id: 'req-a', title: 'A', status: 'COMPLETE' },
    });

    assert.strictEqual(await deleteCacheRecord(cachePath, 'does-not-exist'), false);
  });

  test('deleteCacheRecord returns false when there is no db.json at all', async () => {
    assert.strictEqual(await deleteCacheRecord(cachePath, 'anything'), false);
  });

  test('deleting each request in a group removes only that group, leaving other titles alone', async () => {
    // "Delete Entire Group" is driven by the group's own tree entries and
    // deletes by request id (a title lookup into db.json
    // can't see a cancelled request, which has a directory but no record).
    const dirOld = path.join(cachePath, 'old');
    const dirNew = path.join(cachePath, 'new');
    const dirOther = path.join(cachePath, 'other');
    buildFixture(cachePath, {
      '1': { request_id: 'old', title: 'GroupA', status: 'COMPLETE', data_dir: dirOld },
      '2': { request_id: 'new', title: 'GroupA', status: 'COMPLETE', data_dir: dirNew },
      '3': { request_id: 'submitted', title: 'GroupA', status: 'SUBMITTED' },
      '4': { request_id: 'other', title: 'GroupB', status: 'COMPLETE', data_dir: dirOther },
    });

    const count = (await deleteCacheRecords(cachePath, ['old', 'new', 'submitted'], false)).removed;

    assert.strictEqual(count, 3);
    assert.strictEqual(fs.existsSync(dirOld), false);
    assert.strictEqual(fs.existsSync(dirNew), false);
    assert.strictEqual(fs.existsSync(dirOther), true);

    const remaining = readCacheRecords(cachePath).records;
    assert.deepStrictEqual(
      remaining.map((r) => r.request_id),
      ['other']
    );
  });

  test('scanDirectory returns 0 for a path that does not exist', async () => {
    assert.strictEqual((await scanDirectory(path.join(cachePath, 'nope'))).sizeBytes, 0);
  });

  test('scanDirectory returns 0 for an empty directory', async () => {
    fs.mkdirSync(cachePath, { recursive: true });
    assert.strictEqual((await scanDirectory(cachePath)).sizeBytes, 0);
  });

  test('scanDirectory sums file sizes in a flat directory', async () => {
    fs.mkdirSync(cachePath, { recursive: true });
    fs.writeFileSync(path.join(cachePath, 'a.root'), 'x'.repeat(100));
    fs.writeFileSync(path.join(cachePath, 'b.root'), 'x'.repeat(250));

    assert.strictEqual((await scanDirectory(cachePath)).sizeBytes, 350);
  });

  test('scanDirectory recurses into nested subdirectories', async () => {
    const nested = path.join(cachePath, 'req-1', 'sub');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(cachePath, 'top.root'), 'x'.repeat(10));
    fs.writeFileSync(path.join(cachePath, 'req-1', 'mid.root'), 'x'.repeat(20));
    fs.writeFileSync(path.join(nested, 'deep.root'), 'x'.repeat(30));

    assert.strictEqual((await scanDirectory(cachePath)).sizeBytes, 60);
  });

  test('scanDirectory returns {0, 0} for a path that does not exist', async () => {
    assert.deepStrictEqual(await scanDirectory(path.join(cachePath, 'nope')), { sizeBytes: 0, fileCount: 0, unavailable: true, files: [] });
  });

  test('scanDirectory counts files and sums their size in one walk, including nested subdirectories', async () => {
    const nested = path.join(cachePath, 'req-1', 'sub');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(cachePath, 'top.root'), 'x'.repeat(10));
    fs.writeFileSync(path.join(cachePath, 'req-1', 'mid.root'), 'x'.repeat(20));
    fs.writeFileSync(path.join(nested, 'deep.root'), 'x'.repeat(30));

    const { sizeBytes, fileCount } = await scanDirectory(cachePath);
    assert.deepStrictEqual({ sizeBytes, fileCount }, { sizeBytes: 60, fileCount: 3 });
  });

  test('scanDirectory returns [] for a path that does not exist', async () => {
    assert.deepStrictEqual((await scanDirectory(path.join(cachePath, 'nope'))).files, []);
  });

  test('scanDirectory returns full paths for a flat directory, sorted', async () => {
    fs.mkdirSync(cachePath, { recursive: true });
    fs.writeFileSync(path.join(cachePath, 'b.root'), 'x');
    fs.writeFileSync(path.join(cachePath, 'a.root'), 'x');

    assert.deepStrictEqual((await scanDirectory(cachePath)).files.sort(), [
      path.join(cachePath, 'a.root'),
      path.join(cachePath, 'b.root'),
    ]);
  });

  test('scanDirectory recurses into nested subdirectories, listing only regular files', async () => {
    const nested = path.join(cachePath, 'req-1', 'sub');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(cachePath, 'top.root'), 'x');
    fs.writeFileSync(path.join(cachePath, 'req-1', 'mid.root'), 'x');
    fs.writeFileSync(path.join(nested, 'deep.root'), 'x');

    assert.deepStrictEqual((await scanDirectory(cachePath)).files.sort(), [
      path.join(cachePath, 'req-1', 'mid.root'),
      path.join(cachePath, 'req-1', 'sub', 'deep.root'),
      path.join(cachePath, 'top.root'),
    ].sort());
  });

  test('listCacheDirectories returns every request directory, skipping .servicex and loose files', () => {
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    fs.mkdirSync(path.join(cachePath, 'd8343cf0-2a89-4e08-a536-9b39aac34384'), { recursive: true });
    fs.mkdirSync(path.join(cachePath, 'd8343cf0-2a89-4e08-a536-9b39aac34385'), { recursive: true });
    fs.mkdirSync(path.join(cachePath, 'notes'));
    fs.mkdirSync(path.join(cachePath, '.other'));
    fs.writeFileSync(path.join(cachePath, 'stray.txt'), 'x');

    assert.deepStrictEqual(listCacheDirectories(cachePath).sort(), ['d8343cf0-2a89-4e08-a536-9b39aac34384', 'd8343cf0-2a89-4e08-a536-9b39aac34385']);
  });

  test('listCacheDirectories returns [] for a cache directory that does not exist', () => {
    assert.deepStrictEqual(listCacheDirectories(path.join(cachePath, 'nope')), []);
  });

  test('deleteCacheRecord removes a derived directory that has no db.json record at all', async () => {
    // A cancelled/failed transform: the client created its directory but
    // never wrote a record, so before this there was no way to delete it.
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    fs.writeFileSync(path.join(cachePath, '.servicex', 'db.json'), JSON.stringify({ _default: {} }));
    const orphanDir = path.join(cachePath, 'd8343cf0-2a89-4e08-a536-9b39aac34384');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'partial.root'), 'x');

    const deleted = await deleteCacheRecord(cachePath, 'd8343cf0-2a89-4e08-a536-9b39aac34384');

    assert.strictEqual(deleted, true);
    assert.strictEqual(fs.existsSync(orphanDir), false);
  });

  test('deleteCacheRecord removes the derived directory for a SUBMITTED record with no data_dir', async () => {
    buildFixture(cachePath, { '1': { request_id: 'req-a', title: 'A', status: 'SUBMITTED' } });
    const derivedDir = path.join(cachePath, 'req-a');
    fs.mkdirSync(derivedDir, { recursive: true });
    fs.writeFileSync(path.join(derivedDir, 'partial.root'), 'x');

    const deleted = await deleteCacheRecord(cachePath, 'req-a');

    assert.strictEqual(deleted, true);
    assert.strictEqual(fs.existsSync(derivedDir), false);
    assert.deepStrictEqual(readCacheRecords(cachePath).records, []);
  });

  test('deleteCacheRecord still returns false when there is nothing on disk and no record', async () => {
    buildFixture(cachePath, { '1': { request_id: 'req-a', title: 'A', status: 'COMPLETE' } });

    assert.strictEqual(await deleteCacheRecord(cachePath, 'does-not-exist'), false);
  });

  test('readLabels returns {} when labels.json does not exist yet', () => {
    assert.deepStrictEqual(readLabels(cachePath), {});
  });

  test('setLabel then readLabels round-trips a label, creating .servicex/ if needed', () => {
    setLabel(cachePath, 'req-a', 'signal region A');

    assert.deepStrictEqual(readLabels(cachePath), { 'req-a': 'signal region A' });
  });

  test('setLabel trims surrounding whitespace', () => {
    setLabel(cachePath, 'req-a', '  signal region A  ');

    assert.deepStrictEqual(readLabels(cachePath), { 'req-a': 'signal region A' });
  });

  test('setLabel overwrites an existing label for the same request', () => {
    setLabel(cachePath, 'req-a', 'first');
    setLabel(cachePath, 'req-a', 'second');

    assert.deepStrictEqual(readLabels(cachePath), { 'req-a': 'second' });
  });

  test('setLabel(undefined) clears a label, leaving other labels untouched', () => {
    setLabel(cachePath, 'req-a', 'keep me');
    setLabel(cachePath, 'req-b', 'clear me');

    setLabel(cachePath, 'req-b', undefined);

    assert.deepStrictEqual(readLabels(cachePath), { 'req-a': 'keep me' });
  });

  test('setLabel treats a blank/whitespace-only string as a clear, not an empty label', () => {
    setLabel(cachePath, 'req-a', 'something');

    setLabel(cachePath, 'req-a', '   ');

    assert.deepStrictEqual(readLabels(cachePath), {});
  });

  test('setLabel clearing a request with no label is a no-op that does not create labels.json', () => {
    fs.mkdirSync(cachePath, { recursive: true });

    setLabel(cachePath, 'never-labeled', undefined);

    assert.strictEqual(fs.existsSync(path.join(cachePath, '.servicex', 'labels.json')), false);
  });

  test('readLabels tolerates a corrupted labels.json by treating it as empty', () => {
    fs.mkdirSync(path.join(cachePath, '.servicex'), { recursive: true });
    fs.writeFileSync(path.join(cachePath, '.servicex', 'labels.json'), '{not valid json');

    assert.deepStrictEqual(readLabels(cachePath), {});
  });

  test('deleteCacheRecord also clears the deleted request\'s label', async () => {
    buildFixture(cachePath, { '1': { request_id: 'req-a', title: 'A', status: 'COMPLETE' } });
    setLabel(cachePath, 'req-a', 'signal region A');
    setLabel(cachePath, 'req-b', 'unrelated');

    await deleteCacheRecord(cachePath, 'req-a');

    assert.deepStrictEqual(readLabels(cachePath), { 'req-b': 'unrelated' });
  });

  test('deleteCacheRecord on a request with no label leaves other labels alone and does not error', async () => {
    buildFixture(cachePath, { '1': { request_id: 'req-a', title: 'A', status: 'COMPLETE' } });
    setLabel(cachePath, 'req-b', 'unrelated');

    assert.strictEqual(await deleteCacheRecord(cachePath, 'req-a'), true);
    assert.deepStrictEqual(readLabels(cachePath), { 'req-b': 'unrelated' });
  });
});
