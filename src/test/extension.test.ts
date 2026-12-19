import * as workflowTools from '../workflowTools';
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as configModule from '../config';
import * as cacheDbModule from '../cacheDb';
import { RequestItem, TitleGroupItem } from '../cacheTreeProvider';
import { pythonFileListLiteral } from '../pythonRepr';
import {
  stub,
  restoreStubs,
  makeEntry,
  fakeStatus,
  stubConfig,
  stubCacheRecords,
  stubServiceXApi,
} from './testUtils';

const EXTENSION_ID = 'RogerJanusiak.servicex-vscode-extension';

function assertSamePath(actual: string, expected: string): void {
  assert.strictEqual(path.normalize(actual).toLowerCase(), path.normalize(expected).toLowerCase());
}

async function activateExtension(): Promise<void> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `Extension ${EXTENSION_ID} not found - is it loaded in the test host?`);
  // activate() eagerly computes the cache-size badge once at startup, before
  // any per-test stub exists. Stub loadConfig for that one moment so it
  // can't wander off and read whatever real .servicex/servicex.yaml happens
  // to be findable on the host machine - activation itself must stay
  // hermetic, same as every other test in this file.
  stub(configModule, 'loadConfig', () => {
    throw new Error('no config in test activation');
  });
  await ext!.activate();
  restoreStubs();
}

/** Stubs the fetch pipeline with two backends and two requests (one Fatal with
 *  failed files on testing3), then forces the extension's shared provider to
 *  re-fetch from those stubs - so each test starts from known data no matter
 *  what ran before it. */
async function loadFakeCache(): Promise<void> {
  stubConfig([
    { name: 'uchicago', endpoint: 'https://uchicago.example.org', token: 't1' },
    { name: 'testing3', endpoint: 'https://testing3.example.org', token: 't2' },
  ]);
  stubCacheRecords([
    { request_id: 'u1', title: 'OnUchicago', status: 'COMPLETE' },
    { request_id: 't1', title: 'OnTesting3', status: 'FATAL' },
  ]);
  stubServiceXApi({
    'https://uchicago.example.org': {
      u1: fakeStatus({ requestId: 'u1', title: 'OnUchicago', status: 'Complete' }),
    },
    'https://testing3.example.org': {
      t1: fakeStatus({ requestId: 't1', title: 'OnTesting3', status: 'Fatal', filesFailed: 2 }),
    },
  });
  await vscode.commands.executeCommand('servicex.refreshCache');
}

/** Stubs showQuickPick to answer the Filter... hub with the given action, then
 *  answer the sub-prompt (if any) with `subResult`. */
function driveFilterMenu(action: string, subResult?: unknown): void {
  let call = 0;
  stub(vscode.window, 'showQuickPick', async (items: unknown) => {
    call++;
    if (call === 1) {
      return (items as { action: string }[]).find((i) => i.action === action);
    }
    return subResult;
  });
}

/** Runs Clean on `group` with the confirmation auto-accepted and returns the
 *  warning text it showed - the observable that proves whether the extension's
 *  shared provider currently has an active filter. */
async function captureCleanWarning(group: TitleGroupItem): Promise<string | undefined> {
  let captured: string | undefined;
  stub(vscode.window, 'showInformationMessage', () => Promise.resolve(undefined));
  stub(cacheDbModule, 'deleteCacheRecords', async () => ({ removed: 1, failed: [] }));
  stub(vscode.window, 'showWarningMessage', async (msg: string) => {
    captured = msg;
    return 'Delete';
  });
  await vscode.commands.executeCommand('servicex.cleanGroup', group);
  return captured;
}

function cancelledGroup(): TitleGroupItem {
  const cancelled = makeEntry({ requestId: 'cancelled', status: 'Canceled' });
  return new TitleGroupItem('MyTitle', [cancelled]);
}

suite('extension.ts - activation', () => {
  suiteSetup(activateExtension);

  test('activate() registers all expected commands', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert.ok(!commands.includes('servicex.findTransform'));
    for (const id of [
      'servicex.refreshCache',
      'servicex.deleteFromCache',
      'servicex.setLabel',
      'servicex.cleanGroup',
      'servicex.deleteGroup',
      'servicex.copyRequestId',
      'servicex.copyFileList',
      'servicex.showQuery',
      'servicex.openDashboard',
      'servicex.openCacheFolder',
      'servicex.openCacheRootFolder',
      'servicex.openFilterMenu',
      'servicex.clearAllFilters',
      'servicex.openSortMenu',
      'servicex.groupByTitle',
      'servicex.ungroup',
      'servicex.refreshDashboard',
      'servicex.openDashboardFilterMenu',
      'servicex.clearAllDashboardFilters',
      'servicex.openDashboardSortMenu',
      'servicex.groupDashboardByTitle',
      'servicex.ungroupDashboard',
      'servicex.cancelTransform',
      'servicex.searchCache',
      'servicex.searchDashboard',
      'servicex.deleteVisibleCache',
      'servicex.deleteAllCache',
      'servicex.cleanAllGroups',
      'servicex.watch',
      'servicex.stopWatch',
      'servicex.storage',
      'servicex.lookup',
      'servicex.loadMore',
      'servicex.protect',
      'servicex.unprotect',
      'servicex.selectCompare',
      'servicex.compare',
      'servicex.failureDetails',
      'servicex.exportSamples',
    ]) {
      assert.ok(commands.includes(id), `expected command ${id} to be registered`);
    }
  });
});

suite('extension.ts - command handlers', () => {
  setup(() => stub(workflowTools, 'previewCleanup', async (entries: unknown[]) => entries));
  suiteSetup(activateExtension);

  // The extension keeps one shared CacheTreeProvider for the whole test
  // process, so teardown must reset every piece of state a test can touch
  // through commands: stubs, filters, grouping, and sort.
  teardown(async () => {
    restoreStubs();
    await vscode.commands.executeCommand('servicex.clearAllFilters');
    await vscode.commands.executeCommand('servicex.groupByTitle');
    stub(vscode.window, 'showQuickPick', async (items: unknown) =>
      (items as { sortBy: string; direction: string }[]).find(
        (i) => i.sortBy === 'date' && i.direction === 'desc'
      )
    );
    await vscode.commands.executeCommand('servicex.openSortMenu');
    restoreStubs();
  });

  test('canceling the cleanup preview never confirms or removes requests', async () => {
    stubConfig();
    let touched = false;
    stub(workflowTools, 'previewCleanup', async () => []);
    stub(vscode.window, 'showWarningMessage', async () => { touched = true; });
    stub(cacheDbModule, 'deleteCacheRecords', async () => { touched = true; });
    await vscode.commands.executeCommand('servicex.cleanGroup', cancelledGroup());
    assert.strictEqual(touched, false);
  });

  test('only selected cleanup candidates reach the deletion handler', async () => {
    stubConfig();
    const group = new TitleGroupItem('A', ['a', 'b'].map(requestId => makeEntry({ requestId, status: 'Fatal' })));
    stub(workflowTools, 'previewCleanup', async () => [group.entries[1]]);
    stub(vscode.window, 'showWarningMessage', async () => 'Delete');
    stub(vscode.window, 'showInformationMessage', async () => undefined);
    let removed: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_: string, ids: string[]) => {
      removed = ids;
      return { removed: ids.length, failed: [] };
    });
    await vscode.commands.executeCommand('servicex.cleanGroup', group);
    assert.deepStrictEqual(removed, ['b']);
  });

  test('a changed cache root during confirmation blocks a delete', async () => {
    let root = '/fake/first';
    stub(configModule, 'loadConfig', () => ({ cachePath: root }));
    let deleted = false;
    stub(cacheDbModule, 'deleteCacheRecords', async () => { deleted = true; });
    let warning = '';
    stub(vscode.window, 'showWarningMessage', async (message: string) => {
      warning = message;
      root = '/fake/second';
      return 'Delete';
    });
    const item = new RequestItem(makeEntry({ cacheRoot: root }));
    await vscode.commands.executeCommand('servicex.deleteFromCache', item);
    assert.ok(!deleted);
    assert.match(warning, /cache location changed/);
  });

  test('a label edit from an old cache cannot write to the current cache', async () => {
    stubConfig();
    stub(vscode.window, 'showInputBox', async () => 'wrong cache');
    stub(vscode.window, 'showWarningMessage', async () => undefined);
    let wrote = false;
    stub(cacheDbModule, 'setLabel', () => { wrote = true; });
    await vscode.commands.executeCommand('servicex.setLabel', new RequestItem(makeEntry({ cacheRoot: '/old' })));
    assert.ok(!wrote);
  });

  test('cleanup names the selected failure types and offers label preservation', async () => {
    stubConfig();
    const group = new TitleGroupItem('A', ['Bad Dataset', 'Fatal', 'Canceled'].map(status =>
      makeEntry({ status, requestId: status })));
    let prompt = '';
    let keepLabels = false;
    stub(vscode.window, 'showWarningMessage', async (message: string, _: unknown, ...choices: string[]) => {
      prompt = message;
      return choices.find(choice => choice.includes('Keep Labels'));
    });
    stub(vscode.window, 'showInformationMessage', async () => undefined);
    stub(cacheDbModule, 'deleteCacheRecords', async (_: string, ids: string[], keep: boolean) => {
      keepLabels = keep;
      return { removed: ids.length, failed: [] };
    });
    await vscode.commands.executeCommand('servicex.cleanGroup', group);
    assert.ok(keepLabels);
    for (const status of ['Bad Dataset', 'Fatal', 'Canceled']) assert.ok(prompt.includes(status));
  });

  test('servicex.deleteFromCache does nothing when the user dismisses the confirmation', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => undefined);
    let deleteCalled = false;
    stub(cacheDbModule, 'deleteCacheRecords', async () => {
      deleteCalled = true;
      return true;
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1' }));
    await vscode.commands.executeCommand('servicex.deleteFromCache', item);

    assert.strictEqual(deleteCalled, false);
  });

  test('servicex.deleteFromCache deletes the record when confirmed', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete');
    let deletedRequestId: string | undefined;
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedRequestId = ids[0];
      return { removed: 1, failed: [] };
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1' }));
    await vscode.commands.executeCommand('servicex.deleteFromCache', item);

    assert.strictEqual(deletedRequestId, 'req-1');
    assert.ok(infoMessage?.includes('Deleted cached files for req-1'));
  });

  test('servicex.setLabel does nothing when the input box is dismissed', async () => {
    stub(vscode.window, 'showInputBox', async () => undefined);
    let setLabelCalled = false;
    stub(cacheDbModule, 'setLabel', () => {
      setLabelCalled = true;
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1' }));
    await vscode.commands.executeCommand('servicex.setLabel', item);

    assert.strictEqual(setLabelCalled, false);
  });

  test('servicex.setLabel persists a trimmed label for the request', async () => {
    stubConfig();
    stub(vscode.window, 'showInputBox', async () => '  signal region A  ');
    let captured: { cachePath: string; requestId: string; label: string | undefined } | undefined;
    stub(cacheDbModule, 'setLabel', (cachePath: string, requestId: string, label: string | undefined) => {
      captured = { cachePath, requestId, label };
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', title: 'MyTitle' }));
    await vscode.commands.executeCommand('servicex.setLabel', item);

    assert.strictEqual(captured?.requestId, 'req-1');
    assert.strictEqual(captured?.label, 'signal region A');
  });

  test('servicex.setLabel pre-fills the prompt with the current label', async () => {
    let promptedValue: string | undefined;
    stub(vscode.window, 'showInputBox', async (options: vscode.InputBoxOptions) => {
      promptedValue = options.value;
      return undefined;
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', label: 'existing label' }));
    await vscode.commands.executeCommand('servicex.setLabel', item);

    assert.strictEqual(promptedValue, 'existing label');
  });

  test('servicex.setLabel clears the label when the input is submitted blank', async () => {
    stubConfig();
    stub(vscode.window, 'showInputBox', async () => '   ');
    let capturedLabel: string | undefined | 'unset' = 'unset';
    stub(cacheDbModule, 'setLabel', (_cachePath: string, _requestId: string, label: string | undefined) => {
      capturedLabel = label;
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', label: 'existing label' }));
    await vscode.commands.executeCommand('servicex.setLabel', item);

    assert.strictEqual(capturedLabel, undefined);
  });

  test('servicex.cleanGroup shows "nothing to clean" without prompting when there is nothing to delete', async () => {
    let warningShown = false;
    stub(vscode.window, 'showWarningMessage', async () => {
      warningShown = true;
      return 'Delete';
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const only = makeEntry({ requestId: 'only', status: 'Complete' });
    const group = new TitleGroupItem('MyTitle', [only]);
    await vscode.commands.executeCommand('servicex.cleanGroup', group);

    assert.strictEqual(warningShown, false);
    assert.ok(infoMessage?.includes("Nothing to clean for 'MyTitle'"));
  });

  test('servicex.cleanGroup deletes stale/cancelled entries when confirmed', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete');
    const deletedIds: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedIds.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    stub(vscode.window, 'showInformationMessage', () => Promise.resolve(undefined));

    const newest = makeEntry({ requestId: 'newest', status: 'Complete', submitTime: new Date(500) });
    const older = makeEntry({ requestId: 'older', status: 'Complete', submitTime: new Date(100) });
    const cancelled = makeEntry({ requestId: 'cancelled', status: 'Canceled', submitTime: new Date(300) });
    const group = new TitleGroupItem('MyTitle', [newest, older, cancelled]);

    await vscode.commands.executeCommand('servicex.cleanGroup', group);

    assert.deepStrictEqual(deletedIds.sort(), ['cancelled', 'older']);
  });

  test('servicex.cleanGroup sweeps entries hidden by an active filter, not just the visible ones', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete');
    const deletedIds: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedIds.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    stub(vscode.window, 'showInformationMessage', () => Promise.resolve(undefined));

    const newest = makeEntry({ requestId: 'newest', status: 'Complete', submitTime: new Date(500) });
    const older = makeEntry({ requestId: 'older', status: 'Complete', submitTime: new Date(100) });
    const cancelled = makeEntry({ requestId: 'cancelled', status: 'Canceled', submitTime: new Date(300) });
    // Simulate a status filter set to "Complete" only: the group's visible
    // `entries` excludes the cancelled request, but `allEntries` (what a
    // real filtered CacheTreeProvider would attach) still has everything.
    const group = new TitleGroupItem('MyTitle', [newest, older], [newest, older, cancelled]);

    await vscode.commands.executeCommand('servicex.cleanGroup', group);

    assert.deepStrictEqual(
      deletedIds.sort(),
      ['cancelled', 'older'],
      'Clean should sweep the cancelled request even though it was hidden by the active filter'
    );
  });

  test('servicex.cleanGroup does not mention a filter when none is active', async () => {
    stubConfig();

    const message = await captureCleanWarning(cancelledGroup());

    assert.ok(message, 'expected the confirmation prompt to be shown');
    assert.ok(
      !message!.includes('filter is currently active'),
      `did not expect a filter warning in: ${message}`
    );
  });

  test('a status filter chosen through the Filter menu triggers the cleanGroup warning', async () => {
    await loadFakeCache();
    // Deselect everything - a non-empty, non-"select all" choice, so the
    // filter ends up active rather than cleared.
    driveFilterMenu('status', []);
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());

    assert.ok(
      message?.includes('A filter is currently active'),
      `expected the filter warning in: ${message}`
    );
  });

  test('a backend filter chosen through the Filter menu triggers the cleanGroup warning', async () => {
    await loadFakeCache();
    driveFilterMenu('backend', [{ label: 'testing3' }]);
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());

    assert.ok(
      message?.includes('A filter is currently active'),
      `expected the filter warning in: ${message}`
    );
  });

  test('a failure filter chosen through the Filter menu triggers the cleanGroup warning', async () => {
    await loadFakeCache();
    driveFilterMenu('failures', { label: 'With Failures Only', value: 'withFailures' });
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());

    assert.ok(
      message?.includes('A filter is currently active'),
      `expected the filter warning in: ${message}`
    );
  });

  test('a date filter chosen through the Filter menu triggers the cleanGroup warning', async () => {
    await loadFakeCache();
    driveFilterMenu('date', 'Today');
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());

    assert.ok(
      message?.includes('A filter is currently active'),
      `expected the filter warning in: ${message}`
    );
  });

  test("the Filter menu's Clear All Filters entry removes every active filter", async () => {
    await loadFakeCache();
    driveFilterMenu('status', []);
    await vscode.commands.executeCommand('servicex.openFilterMenu');
    restoreStubs();
    stubConfig();
    stub(workflowTools, 'previewCleanup', async (entries: unknown[]) => entries);

    driveFilterMenu('clear');
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());
    assert.ok(
      !message?.includes('filter is currently active'),
      `did not expect a filter warning in: ${message}`
    );
  });

  test('servicex.clearAllFilters removes every active filter', async () => {
    await loadFakeCache();
    driveFilterMenu('status', []);
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    await vscode.commands.executeCommand('servicex.clearAllFilters');

    const message = await captureCleanWarning(cancelledGroup());
    assert.ok(
      !message?.includes('filter is currently active'),
      `did not expect a filter warning in: ${message}`
    );
  });

  test('dismissing the Filter menu hub leaves filters untouched', async () => {
    stubConfig();
    stub(vscode.window, 'showQuickPick', async () => undefined);
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    const message = await captureCleanWarning(cancelledGroup());
    assert.ok(
      !message?.includes('filter is currently active'),
      `did not expect a filter warning in: ${message}`
    );
  });

  test('the Filter menu shows an info message instead of the status picker when the cache is empty', async () => {
    stubConfig();
    stubCacheRecords([]);
    stubServiceXApi({});
    await vscode.commands.executeCommand('servicex.refreshCache');

    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });
    driveFilterMenu('status');
    await vscode.commands.executeCommand('servicex.openFilterMenu');

    assert.ok(infoMessage?.includes('No cached transform requests to filter yet'));
  });

  test('the Sort menu offers all eight orderings and marks the current one', async () => {
    let captured: { label: string; description?: string }[] = [];
    stub(vscode.window, 'showQuickPick', async (items: unknown) => {
      captured = items as { label: string; description?: string }[];
      return undefined;
    });

    await vscode.commands.executeCommand('servicex.openSortMenu');

    assert.deepStrictEqual(
      captured.map((i) => i.label),
      [
        'Title (A → Z)',
        'Title (Z → A)',
        'Date (Newest First)',
        'Date (Oldest First)',
        'Total Files (Most First)',
        'Total Files (Fewest First)',
        'Total Size (Largest First)',
        'Total Size (Smallest First)',
        'Status (A → Z)',
        'Status (Z → A)',
      ]
    );
    // Teardown resets the shared provider to the default sort, so that is
    // what must carry the "current" marker here.
    assert.deepStrictEqual(
      captured.filter((i) => i.description === 'current').map((i) => i.label),
      ['Date (Newest First)']
    );
  });

  test('picking a sort applies it: the next Sort menu marks the new choice as current', async () => {
    stub(vscode.window, 'showQuickPick', async (items: unknown) =>
      (items as { label: string }[]).find((i) => i.label === 'Title (A → Z)')
    );
    await vscode.commands.executeCommand('servicex.openSortMenu');
    restoreStubs();

    let captured: { label: string; description?: string }[] = [];
    stub(vscode.window, 'showQuickPick', async (items: unknown) => {
      captured = items as { label: string; description?: string }[];
      return undefined;
    });
    await vscode.commands.executeCommand('servicex.openSortMenu');

    assert.deepStrictEqual(
      captured.filter((i) => i.description === 'current').map((i) => i.label),
      ['Title (A → Z)']
    );
  });

  test('servicex.ungroup and servicex.groupByTitle execute cleanly', async () => {
    // The grouped/ungrouped rendering itself is covered by the provider
    // tests; VS Code offers no API to read back a tree view's contents or a
    // context key, so at the command level this covers the wiring only.
    await vscode.commands.executeCommand('servicex.ungroup');
    await vscode.commands.executeCommand('servicex.groupByTitle');
  });

  test('servicex.deleteGroup deletes every request in the group by id when confirmed', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete All');
    const deletedIds: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedIds.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const group = new TitleGroupItem('MyTitle', [
      makeEntry({ requestId: 'a' }),
      makeEntry({ requestId: 'b' }),
      makeEntry({ requestId: 'c' }),
    ]);
    await vscode.commands.executeCommand('servicex.deleteGroup', group);

    // Deletes by request id, so a cancelled request with a directory but no
    // db.json record is included rather than silently skipped.
    assert.deepStrictEqual(deletedIds, ['a', 'b', 'c']);
    assert.ok(infoMessage?.includes('Deleted 3 cached request(s)'));
  });

  function driveSearch(value: string, accept = true) {
    let change: (value: string) => void;
    let submit: () => void;
    let hide: () => void;
    stub(vscode.window, 'createInputBox', () => ({
      value: '',
      onDidChangeValue(fn: typeof change) { change = fn; },
      onDidAccept(fn: typeof submit) { submit = fn; },
      onDidHide(fn: typeof hide) { hide = fn; },
      show() {
        this.value = value;
        change(value);
        if (accept) submit();
        else hide();
      },
      hide() { hide(); },
      dispose() {},
    }));
  }

  test('Delete Visible combines search with filters and ignores cancelled edits', async () => {
    await loadFakeCache();
    driveFilterMenu('backend', [{ label: 'testing3' }]);
    await vscode.commands.executeCommand('servicex.openFilterMenu');
    driveSearch('  CHICAGO ');
    await vscode.commands.executeCommand('servicex.searchCache');
    driveSearch('testing', false);
    await vscode.commands.executeCommand('servicex.searchCache');
    const deleted: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_root: string, ids: string[]) => {
      deleted.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    stub(vscode.window, 'showInformationMessage', async () => undefined);
    const prompts: string[] = [];
    stub(vscode.window, 'showWarningMessage', async (message: string) => {
      prompts.push(message);
      return 'Delete Visible';
    });
    await vscode.commands.executeCommand('servicex.deleteVisibleCache');
    assert.deepStrictEqual(prompts, []);
    driveSearch('ON');
    await vscode.commands.executeCommand('servicex.searchCache');
    await vscode.commands.executeCommand('servicex.deleteVisibleCache');
    assert.match(prompts[0], /1 of 2/);
    assert.deepStrictEqual(deleted, ['t1']);
  });

  test('Delete Visible stops if the search is cleared during confirmation', async () => {
    await loadFakeCache();
    driveSearch('UCHICAGO');
    await vscode.commands.executeCommand('servicex.searchCache');
    let called = false;
    stub(cacheDbModule, 'deleteCacheRecords', async () => { called = true; });
    const prompts: string[] = [];
    stub(vscode.window, 'showWarningMessage', async (message: string) => {
      prompts.push(message);
      await vscode.commands.executeCommand('servicex.clearAllFilters');
      return 'Delete Visible';
    });
    await vscode.commands.executeCommand('servicex.deleteVisibleCache');
    assert.match(prompts[0], /1 of 2/);
    assert.match(prompts[1], /Visible requests changed/);
    assert.strictEqual(called, false);
  });

  test('servicex.deleteAllCache deletes every loaded entry when confirmed', async () => {
    await loadFakeCache();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete All');
    const deletedIds: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedIds.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    await vscode.commands.executeCommand('servicex.deleteAllCache');

    assert.deepStrictEqual(deletedIds.sort(), ['t1', 'u1']);
    assert.ok(infoMessage?.includes('Deleted 2 cached request(s)'));
  });

  test('servicex.deleteAllCache does nothing when the user dismisses the confirmation', async () => {
    await loadFakeCache();
    stub(vscode.window, 'showWarningMessage', async () => undefined);
    let deleteCalled = false;
    stub(cacheDbModule, 'deleteCacheRecords', async () => {
      deleteCalled = true;
      return true;
    });

    await vscode.commands.executeCommand('servicex.deleteAllCache');

    assert.strictEqual(deleteCalled, false);
  });

  test('servicex.deleteAllCache reports an already-empty cache instead of prompting', async () => {
    stubConfig();
    stubCacheRecords([]);
    stubServiceXApi({});
    await vscode.commands.executeCommand('servicex.refreshCache');

    let warned = false;
    stub(vscode.window, 'showWarningMessage', async () => {
      warned = true;
      return undefined;
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    await vscode.commands.executeCommand('servicex.deleteAllCache');

    assert.strictEqual(warned, false, 'must not prompt when there is nothing to delete');
    assert.ok(infoMessage?.includes('already empty'));
  });

  test('servicex.cleanAllGroups deletes only what each group\'s clean plan selects', async () => {
    // Two titles: "Keep" has a newer and an older Complete (older should go,
    // newer stays), "Gone" is Canceled (always goes).
    stubConfig();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-clean-'));
    try {
      fs.writeFileSync(path.join(dir, 'result.root'), 'x');
      stubCacheRecords([
        { request_id: 'newer', title: 'Keep', status: 'COMPLETE', data_dir: dir },
        { request_id: 'older', title: 'Keep', status: 'COMPLETE', data_dir: dir },
        { request_id: 'cancelled', title: 'Gone', status: 'CANCELED' },
      ]);
      stubServiceXApi({
        'https://default.example.org': {
          newer: fakeStatus({ requestId: 'newer', title: 'Keep', submitTime: new Date(500) }),
          older: fakeStatus({ requestId: 'older', title: 'Keep', submitTime: new Date(100) }),
          cancelled: fakeStatus({ requestId: 'cancelled', title: 'Gone', status: 'Canceled' }),
        },
      });
      await vscode.commands.executeCommand('servicex.refreshCache');

      stub(vscode.window, 'showWarningMessage', async () => 'Clean');
      const deletedIds: string[] = [];
      stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
        deletedIds.push(...ids);
        return { removed: ids.length, failed: [] };
      });
      let infoMessage: string | undefined;
      stub(vscode.window, 'showInformationMessage', (msg: string) => {
        infoMessage = msg;
        return Promise.resolve(undefined);
      });

      await vscode.commands.executeCommand('servicex.cleanAllGroups');

      assert.deepStrictEqual(deletedIds.sort(), ['cancelled', 'older']);
      assert.ok(infoMessage?.includes('Cleaned 2 cached request(s)'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('servicex.cleanAllGroups reports nothing to clean when every group is already tidy', async () => {
    stubConfig();
    stubCacheRecords([{ request_id: 'only', title: 'Solo', status: 'COMPLETE' }]);
    stubServiceXApi({
      'https://default.example.org': { only: fakeStatus({ requestId: 'only', title: 'Solo' }) },
    });
    await vscode.commands.executeCommand('servicex.refreshCache');

    let warned = false;
    stub(vscode.window, 'showWarningMessage', async () => {
      warned = true;
      return undefined;
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    await vscode.commands.executeCommand('servicex.cleanAllGroups');

    assert.strictEqual(warned, false, 'must not prompt when there is nothing to clean');
    assert.ok(infoMessage?.includes('Nothing to clean'));
  });

  test('servicex.deleteGroup deletes the full unfiltered group, not just the visible rows', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Delete All');
    const deletedIds: string[] = [];
    stub(cacheDbModule, 'deleteCacheRecords', async (_cachePath: string, ids: string[]) => {
      deletedIds.push(...ids);
      return { removed: ids.length, failed: [] };
    });
    stub(vscode.window, 'showInformationMessage', () => Promise.resolve(undefined));

    // entries (visible) is a subset of allEntries (the whole group) - the
    // "Delete ALL" wording has to mean the whole group.
    const visible = [makeEntry({ requestId: 'a' })];
    const all = [makeEntry({ requestId: 'a' }), makeEntry({ requestId: 'hidden-by-filter' })];
    await vscode.commands.executeCommand(
      'servicex.deleteGroup',
      new TitleGroupItem('MyTitle', visible, all)
    );

    assert.deepStrictEqual(deletedIds, ['a', 'hidden-by-filter']);
  });

  // vscode.env.clipboard is a genuinely frozen object at runtime (unlike
  // vscode.window's methods above), so these use the real clipboard rather
  // than stubbing it - harmless in a test host, and arguably more faithful.
  test('servicex.copyRequestId copies the request id to the clipboard', async () => {
    await vscode.env.clipboard.writeText('sentinel-before');

    const item = new RequestItem(makeEntry({ requestId: 'req-xyz' }));
    await vscode.commands.executeCommand('servicex.copyRequestId', item);

    assert.strictEqual(await vscode.env.clipboard.readText(), 'req-xyz');
  });

  test('servicex.copyFileList copies a {title: [files]} literal matching what deliver() would print', async () => {
    await vscode.env.clipboard.writeText('sentinel-before');

    const item = new RequestItem(
      makeEntry({ title: 'MySample', fileList: ['/a/file1.root', '/a/file2.root'] })
    );
    await vscode.commands.executeCommand('servicex.copyFileList', item);

    assert.strictEqual(
      await vscode.env.clipboard.readText(),
      "{'MySample': ['/a/file1.root', '/a/file2.root']}"
    );
  });

  test('servicex.copyFileList escapes quotes in titles and paths the way Python\'s repr() would', async () => {
    await vscode.env.clipboard.writeText('sentinel-before');

    const item = new RequestItem(
      makeEntry({ title: "Roger's Sample", fileList: ["/a/it's a file.root"] })
    );
    await vscode.commands.executeCommand('servicex.copyFileList', item);

    assert.strictEqual(
      await vscode.env.clipboard.readText(),
      `{"Roger's Sample": ["/a/it's a file.root"]}`
    );
  });

  test('servicex.copyFileList shows an info message instead of copying when there is nothing to copy', async () => {
    await vscode.env.clipboard.writeText('sentinel-before');
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-empty', fileList: undefined }));
    await vscode.commands.executeCommand('servicex.copyFileList', item);

    assert.strictEqual(await vscode.env.clipboard.readText(), 'sentinel-before');
    assert.ok(infoMessage?.includes('No downloaded files to copy for req-empty'));
  });

  test('servicex.copyFileList copies files found on disk under dataDir even when the record has no file_list ' +
    '(e.g. a cancelled or still-running request)', async () => {
    // This is the bug report: the panel already shows these files (their
    // count/size come straight from disk - see buildRequestDetails), but
    // file_list is only ever written once a download fully finishes, so a
    // cancelled/still-running/record-less request always has fileList
    // undefined even though real files are sitting in dataDir.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicex-copyfilelist-test-'));
    try {
      fs.writeFileSync(path.join(dataDir, 'b.root'), 'x');
      fs.writeFileSync(path.join(dataDir, 'a.root'), 'x');
      await vscode.env.clipboard.writeText('sentinel-before');

      const item = new RequestItem(
        makeEntry({ requestId: 'req-disk', title: 'MySample', dataDir, fileList: undefined })
      );
      await vscode.commands.executeCommand('servicex.copyFileList', item);

      // Built through pythonFileListLiteral rather than interpolated raw:
      // on Windows these paths contain backslashes, which have to come out
      // escaped. The formatting itself is covered directly in
      // pythonRepr.test.ts; what matters here is *which* files were picked
      // up, and in what order.
      assert.strictEqual(
        await vscode.env.clipboard.readText(),
        pythonFileListLiteral('MySample', [path.join(dataDir, 'a.root'), path.join(dataDir, 'b.root')])
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('servicex.copyFileList prefers files on disk over a stale record file_list', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicex-copyfilelist-test-'));
    try {
      fs.writeFileSync(path.join(dataDir, 'current.root'), 'x');
      fs.writeFileSync(path.join(dataDir, 'b.root.part'), 'x');
      fs.mkdirSync(path.join(dataDir, '.hidden'));
      fs.writeFileSync(path.join(dataDir, '.hidden', 'other.root'), 'x');
      await vscode.env.clipboard.writeText('sentinel-before');

      const item = new RequestItem(
        makeEntry({ requestId: 'req-both', title: 'MySample', dataDir, fileList: ['/stale/old-path.root', path.join(dataDir, 'current.root')] })
      );
      await vscode.commands.executeCommand('servicex.copyFileList', item);

      assert.strictEqual(
        await vscode.env.clipboard.readText(),
        pythonFileListLiteral('MySample', [path.join(dataDir, 'current.root')])
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('servicex.copyFileList does not copy unavailable paths', async () => {
    await vscode.env.clipboard.writeText('sentinel-before');

    const item = new RequestItem(
      makeEntry({
        requestId: 'req-fallback',
        title: 'MySample',
        dataDir: '/does/not/exist',
        fileList: ['/a/file1.root'],
      })
    );
    await vscode.commands.executeCommand('servicex.copyFileList', item);

    assert.strictEqual(await vscode.env.clipboard.readText(), 'sentinel-before');
  });

  test('servicex.openDashboard opens the transformation-request page for the entry\'s backend', async () => {
    stubConfig([
      { name: 'uchicago', endpoint: 'https://servicex.af.uchicago.edu/', token: 't1' },
      { name: 'testing3', endpoint: 'https://testing3.example.org', token: 't2' },
    ]);
    let openedUrl: string | undefined;
    stub(vscode.env, 'openExternal', async (uri: vscode.Uri) => {
      openedUrl = uri.toString();
      return true;
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'uchicago' }));
    await vscode.commands.executeCommand('servicex.openDashboard', item);

    // The endpoint's trailing slash must not produce a doubled slash in the URL.
    assert.strictEqual(openedUrl, 'https://servicex.af.uchicago.edu/transformation-request/req-1');
  });

  test('servicex.openDashboard shows an info message instead when the entry has no known backend', async () => {
    let openCalled = false;
    stub(vscode.env, 'openExternal', async () => {
      openCalled = true;
      return true;
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-stale', backend: undefined }));
    await vscode.commands.executeCommand('servicex.openDashboard', item);

    assert.strictEqual(openCalled, false);
    assert.ok(infoMessage?.includes("Can't open the dashboard for req-stale"));
    assert.ok(infoMessage?.includes('backend'));
  });

  test('servicex.openDashboard shows an info message when the backend is not in the current config', async () => {
    stubConfig([{ name: 'uchicago', endpoint: 'https://servicex.af.uchicago.edu/', token: 't1' }]);
    let openCalled = false;
    stub(vscode.env, 'openExternal', async () => {
      openCalled = true;
      return true;
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    // "renamed" isn't in the stubbed config - e.g. the user renamed/removed
    // that backend from servicex.yaml since this request was cached.
    const item = new RequestItem(makeEntry({ requestId: 'req-2', backend: 'renamed' }));
    await vscode.commands.executeCommand('servicex.openDashboard', item);

    assert.strictEqual(openCalled, false);
    assert.ok(infoMessage?.includes("Can't open the dashboard for req-2"));
    assert.ok(infoMessage?.includes("'renamed'"));
  });

  test("servicex.openCacheFolder opens the request's data_dir as a new VS Code window", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicex-open-folder-test-'));
    try {
      const realExecuteCommand = vscode.commands.executeCommand;
      let openFolderArgs: unknown[] | undefined;
      stub(
        vscode.commands,
        'executeCommand',
        // Pass every command through to the real dispatcher (so our own
        // servicex.openCacheFolder invocation below still reaches its real
        // handler) except vscode.openFolder itself, which would otherwise
        // try to tear down this very test host and open a new window.
        (command: string, ...args: unknown[]) => {
          if (command === 'vscode.openFolder') {
            openFolderArgs = args;
            return Promise.resolve();
          }
          return (realExecuteCommand as (...a: unknown[]) => Thenable<unknown>)(command, ...args);
        }
      );

      const item = new RequestItem(makeEntry({ requestId: 'req-1', dataDir }));
      await vscode.commands.executeCommand('servicex.openCacheFolder', item);

      assert.ok(openFolderArgs, 'expected vscode.openFolder to have been invoked');
      const [uri, forceNewWindow] = openFolderArgs!;
      assertSamePath((uri as vscode.Uri).fsPath, dataDir);
      assert.strictEqual(forceNewWindow, true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('servicex.openCacheFolder shows an info message instead when the request has no data_dir', async () => {
    let openFolderCalled = false;
    const realExecuteCommand = vscode.commands.executeCommand;
    stub(vscode.commands, 'executeCommand', (command: string, ...args: unknown[]) => {
      if (command === 'vscode.openFolder') {
        openFolderCalled = true;
        return Promise.resolve();
      }
      return (realExecuteCommand as (...a: unknown[]) => Thenable<unknown>)(command, ...args);
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-submitted', dataDir: undefined }));
    await vscode.commands.executeCommand('servicex.openCacheFolder', item);

    assert.strictEqual(openFolderCalled, false);
    assert.ok(infoMessage?.includes('No downloaded files to open for req-submitted yet'));
  });

  test('servicex.openCacheFolder shows an info message instead when the data_dir no longer exists on disk', async () => {
    let openFolderCalled = false;
    const realExecuteCommand = vscode.commands.executeCommand;
    stub(vscode.commands, 'executeCommand', (command: string, ...args: unknown[]) => {
      if (command === 'vscode.openFolder') {
        openFolderCalled = true;
        return Promise.resolve();
      }
      return (realExecuteCommand as (...a: unknown[]) => Thenable<unknown>)(command, ...args);
    });
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    // A data_dir the local db still references but that was removed some
    // other way (e.g. manually, or by a different tool) since it was cached.
    const missingDir = path.join(os.tmpdir(), 'servicex-does-not-exist-' + Date.now());
    const item = new RequestItem(makeEntry({ requestId: 'req-gone', dataDir: missingDir }));
    await vscode.commands.executeCommand('servicex.openCacheFolder', item);

    assert.strictEqual(openFolderCalled, false);
    assert.ok(infoMessage?.includes("doesn't exist on disk"));
  });

  test('servicex.openCacheRootFolder opens the configured cache_path as a new VS Code window', async () => {
    const cachePath = fs.mkdtempSync(path.join(os.tmpdir(), 'servicex-cache-root-test-'));
    try {
      stub(configModule, 'loadConfig', () => ({
        endpoints: [],
        cachePath,
        configFile: '/fake/servicex.yaml',
      }));

      const realExecuteCommand = vscode.commands.executeCommand;
      let openFolderArgs: unknown[] | undefined;
      stub(vscode.commands, 'executeCommand', (command: string, ...args: unknown[]) => {
        if (command === 'vscode.openFolder') {
          openFolderArgs = args;
          return Promise.resolve();
        }
        return (realExecuteCommand as (...a: unknown[]) => Thenable<unknown>)(command, ...args);
      });

      await vscode.commands.executeCommand('servicex.openCacheRootFolder');

      assert.ok(openFolderArgs, 'expected vscode.openFolder to have been invoked');
      const [uri, forceNewWindow] = openFolderArgs!;
      assertSamePath((uri as vscode.Uri).fsPath, cachePath);
      assert.strictEqual(forceNewWindow, true);
    } finally {
      fs.rmSync(cachePath, { recursive: true, force: true });
    }
  });
});

suite('extension.ts - dashboard command handlers', () => {
  suiteSetup(activateExtension);

  // Mirrors the cache panel's teardown above: reset the dashboard panel's
  // own shared-provider state so tests don't leak filters/grouping/sort
  // into each other.
  teardown(async () => {
    restoreStubs();
    await vscode.commands.executeCommand('servicex.clearAllDashboardFilters');
    await vscode.commands.executeCommand('servicex.groupDashboardByTitle');
    stub(vscode.window, 'showQuickPick', async (items: unknown) =>
      (items as { sortBy: string; direction: string }[]).find(
        (i) => i.sortBy === 'date' && i.direction === 'desc'
      )
    );
    await vscode.commands.executeCommand('servicex.openDashboardSortMenu');
    restoreStubs();
  });

  test('servicex.refreshDashboard and grouping/ungrouping execute cleanly', async () => {
    stubConfig();
    stubServiceXApi({}, { 'https://default.example.org': [] });

    await vscode.commands.executeCommand('servicex.refreshDashboard');
    await vscode.commands.executeCommand('servicex.ungroupDashboard');
    await vscode.commands.executeCommand('servicex.groupDashboardByTitle');
  });

  test('the Dashboard Filter menu shows an info message instead of the status picker when nothing has loaded', async () => {
    stubConfig();
    stubServiceXApi({}, { 'https://default.example.org': [] });
    await vscode.commands.executeCommand('servicex.refreshDashboard');

    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });
    driveFilterMenu('status');
    await vscode.commands.executeCommand('servicex.openDashboardFilterMenu');

    assert.ok(infoMessage?.includes('No dashboard transforms to filter yet'));
  });

  test('servicex.clearAllDashboardFilters clears filters set through the Dashboard Filter menu', async () => {
    stubConfig();
    stubServiceXApi(
      {},
      { 'https://default.example.org': [fakeStatus({ requestId: 'a1', title: 'A', status: 'Complete' })] }
    );
    await vscode.commands.executeCommand('servicex.refreshDashboard');

    driveFilterMenu('status', []);
    await vscode.commands.executeCommand('servicex.openDashboardFilterMenu');

    // No API to read the tree back directly (see the cache-panel note above)
    // - clearing must simply execute without error, and a second Filter
    // menu open should offer "All" again rather than the narrowed set.
    let statusDescription: string | undefined;
    stub(vscode.window, 'showQuickPick', async (items: unknown) => {
      statusDescription = (items as { action: string; description?: string }[]).find(
        (i) => i.action === 'status'
      )?.description;
      return undefined;
    });
    await vscode.commands.executeCommand('servicex.openDashboardFilterMenu');
    assert.strictEqual(statusDescription, '');

    await vscode.commands.executeCommand('servicex.clearAllDashboardFilters');

    stub(vscode.window, 'showQuickPick', async (items: unknown) => {
      statusDescription = (items as { action: string; description?: string }[]).find(
        (i) => i.action === 'status'
      )?.description;
      return undefined;
    });
    await vscode.commands.executeCommand('servicex.openDashboardFilterMenu');
    assert.strictEqual(statusDescription, 'All');
  });

  test('the Dashboard Sort menu offers all eight orderings, independent of the cache panel', async () => {
    let captured: { label: string; description?: string }[] = [];
    stub(vscode.window, 'showQuickPick', async (items: unknown) => {
      captured = items as { label: string; description?: string }[];
      return undefined;
    });

    await vscode.commands.executeCommand('servicex.openDashboardSortMenu');

    assert.deepStrictEqual(
      captured.map((i) => i.label),
      [
        'Title (A → Z)',
        'Title (Z → A)',
        'Date (Newest First)',
        'Date (Oldest First)',
        'Total Files (Most First)',
        'Total Files (Fewest First)',
        'Status (A → Z)',
        'Status (Z → A)',
      ]
    );
  });

  test('servicex.cancelTransform does nothing when the user dismisses the confirmation', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => undefined);
    let cancelCalled = false;
    stubServiceXApi({}, {}, { onCancel: () => (cancelCalled = true) });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default', status: 'Running' }), {
      contextValue: 'servicexDashboardRequest-running',
    });
    await vscode.commands.executeCommand('servicex.cancelTransform', item);

    assert.strictEqual(cancelCalled, false);
  });

  test('servicex.cancelTransform cancels and refreshes the dashboard tree when confirmed', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Cancel Transform');
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });
    let cancelledId: string | undefined;
    stubServiceXApi({}, {}, { onCancel: (requestId) => (cancelledId = requestId) });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default', status: 'Running' }), {
      contextValue: 'servicexDashboardRequest-running',
    });
    await vscode.commands.executeCommand('servicex.cancelTransform', item);

    assert.strictEqual(cancelledId, 'req-1');
    assert.ok(infoMessage?.includes('Cancelled req-1'));
  });

  test('servicex.cancelTransform shows an error instead of an info message when the cancel call fails', async () => {
    stubConfig();
    stub(vscode.window, 'showWarningMessage', async () => 'Cancel Transform');
    let errorMessage: string | undefined;
    stub(vscode.window, 'showErrorMessage', (msg: string) => {
      errorMessage = msg;
      return Promise.resolve(undefined);
    });
    let infoCalled = false;
    stub(vscode.window, 'showInformationMessage', () => {
      infoCalled = true;
      return Promise.resolve(undefined);
    });
    stubServiceXApi({}, {}, { cancelErrorByRequestId: { 'req-1': new Error('ServiceX WebAPI error 500') } });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default', status: 'Running' }), {
      contextValue: 'servicexDashboardRequest-running',
    });
    await vscode.commands.executeCommand('servicex.cancelTransform', item);

    assert.strictEqual(infoCalled, false);
    assert.ok(errorMessage?.includes("Couldn't cancel req-1"));
    assert.ok(errorMessage?.includes('ServiceX WebAPI error 500'));
  });

  test('servicex.cancelTransform shows an info message instead of cancelling when the entry has no known backend', async () => {
    let cancelCalled = false;
    stubServiceXApi({}, {}, { onCancel: () => (cancelCalled = true) });
    stub(vscode.window, 'showWarningMessage', async () => 'Cancel Transform');
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-stale', backend: undefined, status: 'Running' }), {
      contextValue: 'servicexDashboardRequest-running',
    });
    await vscode.commands.executeCommand('servicex.cancelTransform', item);

    assert.strictEqual(cancelCalled, false);
    assert.ok(infoMessage?.includes("Can't cancel the transform for req-stale"));
  });
});

suite('extension.ts - servicex.showQuery', () => {
  suiteSetup(activateExtension);
  teardown(restoreStubs);

  const PYTHON_QUERY = 'def run_query(input_filenames=None):\n    return {"met": []}';

  /** Captures what the command would have opened, without leaving editors
   *  behind in the shared test window. */
  function captureOpenedDocument(): { value?: { content: string; language: string } } {
    const captured: { value?: { content: string; language: string } } = {};
    stub(vscode.workspace, 'openTextDocument', async (options: unknown) => {
      captured.value = options as { content: string; language: string };
      return {} as vscode.TextDocument;
    });
    stub(vscode.window, 'showTextDocument', async () => undefined);
    return captured;
  }

  /** Points the one configured backend at a transform with `selection`. */
  function stubSelection(selection: string, overrides: Record<string, unknown> = {}): void {
    stubConfig();
    stubServiceXApi({
      'https://default.example.org': {
        'req-1': fakeStatus({ requestId: 'req-1', selection, ...overrides }),
      },
    });
  }

  test('opens the decoded query for an uproot-raw request, headed by its provenance', async () => {
    stubSelection('[{"treename":"Events","filter_name":["MET_pt"]}]', {
      did: 'rucio://mc23_13p6TeV.601229',
      resultFormat: 'root-ttree',
    });
    const captured = captureOpenedDocument();

    const item = new RequestItem(
      makeEntry({ requestId: 'req-1', title: 'My Sample', backend: 'default', codegen: 'uproot-raw' })
    );
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.ok(captured.value, 'expected a document to have been opened');
    // JSON gets // comments so the whole document stays valid jsonc.
    assert.strictEqual(captured.value!.language, 'jsonc');
    assert.ok(captured.value!.content.startsWith('// Request: req-1\n'), captured.value!.content);
    assert.ok(captured.value!.content.includes('// Title:   My Sample'));
    assert.ok(captured.value!.content.includes('// Backend: default'));
    assert.ok(captured.value!.content.includes('// Codegen: uproot-raw'));
    assert.ok(captured.value!.content.includes('// Dataset: rucio://mc23_13p6TeV.601229'));
    assert.ok(captured.value!.content.includes('"treename":"Events"'));
  });

  test('recovers the literal source of a python-function request', async () => {
    stubSelection(Buffer.from(PYTHON_QUERY).toString('base64'));
    const captured = captureOpenedDocument();

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default', codegen: 'python' }));
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.strictEqual(captured.value?.language, 'python');
    assert.ok(captured.value!.content.endsWith(`${PYTHON_QUERY}\n`), captured.value!.content);
  });

  test('shows a selection it cannot decode as-is rather than failing', async () => {
    stubSelection('this is not any selection encoding');
    const captured = captureOpenedDocument();

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default' }));
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.strictEqual(captured.value?.language, 'plaintext');
    assert.ok(captured.value!.content.endsWith('this is not any selection encoding\n'));
    assert.ok(captured.value!.content.includes("didn't match any encoding"));
  });

  test('shows an info message when the backend returns no selection', async () => {
    stubSelection('   ');
    const captured = captureOpenedDocument();
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default' }));
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.strictEqual(captured.value, undefined);
    assert.ok(infoMessage?.includes("didn't return a query for req-1"), infoMessage);
  });

  test('shows an info message instead when the entry has no known backend', async () => {
    stubConfig();
    const captured = captureOpenedDocument();
    let infoMessage: string | undefined;
    stub(vscode.window, 'showInformationMessage', (msg: string) => {
      infoMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-stale', backend: undefined }));
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.strictEqual(captured.value, undefined);
    assert.ok(infoMessage?.includes("Can't show the query for req-stale"), infoMessage);
  });

  test('reports a failed fetch as an error instead of opening an empty document', async () => {
    stubConfig();
    stubServiceXApi({ 'https://default.example.org': { 'req-1': new Error('ServiceX WebAPI error 500') } });
    const captured = captureOpenedDocument();
    let errorMessage: string | undefined;
    stub(vscode.window, 'showErrorMessage', (msg: string) => {
      errorMessage = msg;
      return Promise.resolve(undefined);
    });

    const item = new RequestItem(makeEntry({ requestId: 'req-1', backend: 'default' }));
    await vscode.commands.executeCommand('servicex.showQuery', item);

    assert.strictEqual(captured.value, undefined);
    assert.ok(errorMessage?.includes("Couldn't fetch the query for req-1"), errorMessage);
    assert.ok(errorMessage?.includes('ServiceX WebAPI error 500'), errorMessage);
  });

  test('ships the qastle decoder the command shells out to', () => {
    const extensionPath = vscode.extensions.getExtension(EXTENSION_ID)!.extensionPath;

    assert.ok(fs.existsSync(path.join(extensionPath, 'resources', 'decode_qastle.py')));
  });
});
