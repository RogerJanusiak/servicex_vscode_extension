# ServiceX Helper

A VS Code extension for managing [ServiceX](https://github.com/ssl-hep/ServiceX_frontend)
transform caches and jobs.

It adds a "ServiceX Helper" icon to the Activity Bar with a "Cached Transforms" view,
which lists every transform request in your local ServiceX cache, grouped by
title and refreshed from the backend.

Click the magnifying glass in **Cached Transforms** or **Dashboard** to
filter that view as you type. Search matches any part of the sample title,
ignoring case. Use the filter menu to select a backend or status.
Press Enter to keep the search or Esc to restore the previous one. Submit
an empty search to keep only the other filters.

In **Cached Transforms**, check the matching count and size, then choose
**… → Delete Visible Cached Transforms**. This includes all matching requests
inside collapsed groups. If everything matches, the confirmation warns that
the entire cache is selected. **Delete All Cached Transforms** always ignores
filters and search.

Hovering over a row gives you:
- On a single request: **Delete from Cache** - removes its downloaded files
  and cache record.
- On a title group, **Clean Old Requests** keeps the newest usable download
  and skips incomplete or unavailable copies. It also selects Canceled,
  Fatal and Bad Dataset runs. **Delete Entire Group** removes all requests
  under that title, including any hidden by filters.

In deletion dialogs, choose the **Keep Labels** option to retain your
request labels. The standard action removes them. Check the cache folder
in the dialog before confirming. If the local database is corrupt, the
extension blocks deletion until you back up and repair `.servicex/db.json`.

Relative cache paths resolve from the first workspace folder, or from the
configuration file's directory when no folder is open. Use an absolute
path if you run the Python client from another directory. The extension
recognizes requests recorded in the database and UUID-named request
directories. Keep unrelated folders outside the cache.

Right-clicking a single request also gives you:
- **Copy Request ID** - copies the request ID to the clipboard.
- **Copy File List** - copies the paths of that request's downloaded files
  as a Python dictionary such as `{'Sample': ['/cache/run/a.root']}`.
  Hidden files and incomplete transfers are excluded.
- **Show Query** - opens the query that produced the request in a scratch
  editor. See below.

## Look up and compare runs

Use **Look Up Request ID** for an explicit lookup on a chosen backend.
The dashboard starts with 30 requests per backend. **Load More** adds 30, and **Show all
fetched requests** applies your filters to the entire fetched history.

Right-click a request and choose **Select for Comparison**, then choose
**Compare with Selected** on a second request. The read-only diff includes
the query, dataset, code generator and format when available. Use **Show
Failure Details** to view counts, copy a diagnostic summary or open logs
if the backend provides them.

## Monitor a transfer

Right-click **Watch Transform** to receive one notification in this window.
For cached requests choose backend completion or local download completion.
Watches continue when collapsed and end when you stop watching, the selected
outcome is reached, status retries run out or the window closes.

Expanded cache rows show recent disk growth and the last observed progress.
Remaining bytes require a complete backend result listing. Estimated time
also requires at least three consistent positive samples. Idle periods,
missing size data and decreases in local bytes suppress the estimate.

## Manage large caches

- **Cache Storage Overview** shows the cache path, volume free space and
  requests by size. Volume space can differ from a personal quota.
  Set `servicex.minimumFreeSpaceGB` in GiB to enable low-space warnings
  (zero disables them).
- **Protect from Cleanup** excludes a request from routine cleaning.
  Protection is local to the VS Code profile and cache path. Explicit
  deletion of protected requests requires an additional confirmation.
  Deselect any runs to retain in the cleanup preview or press Escape.
- **Export Cached Samples** verifies complete local samples and offers
  a Python dictionary on the clipboard or a JSON file. Duplicate titles
  require distinct keys. Incomplete samples can be excluded or the export
  canceled.

## Show Query

The local cache doesn't keep your query - only the hash it was reduced to -
so **Show Query** asks the backend for the transform's `selection` string and
decodes it. What comes back depends on how you submitted the request:

| Query type | Stored as | You get back |
| --- | --- | --- |
| `FuncADLQuery` | qastle (an s-expression form of the Python AST) | Equivalent func_adl source |
| `PythonFunction` | base64 of the function's source | That source, exactly |
| `UprootRawQuery` | JSON | That JSON, exactly |
| `TopCPQuery` | JSON with the YAML inlined | That JSON, exactly |

Only func_adl queries are approximate: qastle preserves the query's
structure, its lambda parameter names, and every literal, so the recovered
source runs the same way - but comments, formatting, and the names of any
intermediate variables you built the query out of aren't in there to recover.

Two things happen to a func_adl query on the way out. The generated
`MetaData(...)` wrappers are removed: the backend packages
(`func_adl_servicex_xaodr25` and friends) add one for every C++ type and
method the query touches - include files, link libraries, injected code - and
a query with a couple of dozen `.pt()` calls can end up under seventy of
them, which buries the Selects you actually wrote. Set
`servicex.showQueryMetadata` to keep them. The result is then laid out over
several lines, using [black](https://black.readthedocs.io) if the interpreter
has it and a built-in fallback formatter otherwise.

Decoding qastle needs a Python interpreter with the `qastle` package, since
there's no JavaScript implementation of it. Anyone who has submitted a
func_adl query already has one (`servicex` depends on `func_adl`, which
depends on `qastle`), and the extension looks for it in this order:

1. `servicex.pythonPath`, if you set it.
2. The interpreter the Python extension has selected for the workspace.
3. `python3`, then `python`, from `PATH`.

If none of those work out, the raw qastle is shown instead, indented for
readability, with a note explaining what to fix. Over Remote-SSH all of this
runs on the remote, alongside the environment you submit queries from.

## Development

```bash
npm install
```

Then open this folder in VS Code and press `F5` to launch an Extension
Development Host with the extension loaded.

### Testing

```bash
npm test
```

Runs the full test suite inside a real (headless) VS Code instance via
[`@vscode/test-cli`](https://www.npmjs.com/package/@vscode/test-cli). Also
runs automatically on every push and pull request via
[`.github/workflows/test.yml`](.github/workflows/test.yml).

## License

[BSD 3-Clause](LICENSE)
