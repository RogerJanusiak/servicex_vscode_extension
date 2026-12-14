import * as fs from 'fs';
import * as path from 'path';

export interface CacheDbRecord {
  hash?: string;
  title?: string;
  request_id?: string;
  status?: string;
  submit_time?: string;
  [key: string]: unknown;
}

export interface ReadCacheRecordsResult {
  records: CacheDbRecord[];
  /** Number of entries in the default table that couldn't be read and were
   *  skipped - always 0 unless db.json is corrupted. */
  corrupted: number;
}

/**
 * Reads the local TinyDB cache the servicex Python client maintains at
 * <cache_path>/.servicex/db.json. TinyDB stores one JSON object per table
 * (we only ever use the default table), keyed by numeric doc id.
 *
 * db.json is rewritten wholesale on every change, so a process killed
 * mid-write (or a full disk) can leave it truncated. Rather than losing
 * every cached request over one bad write, a parse failure falls back to
 * recovering whatever complete entries it can and reports the rest as
 * corrupted instead of throwing.
 */
export function readCacheRecords(cachePath: string): ReadCacheRecordsResult {
  const dbPath = path.join(cachePath, '.servicex', 'db.json');
  if (!fs.existsSync(dbPath)) {
    return { records: [], corrupted: 0 };
  }

  const text = fs.readFileSync(dbPath, 'utf8');
  if (text.trim() === '') {
    // A fresh cache the servicex Python client hasn't written to yet - not
    // corruption, nothing was ever there to lose.
    return { records: [], corrupted: 0 };
  }
  try {
    const raw = JSON.parse(text);
    const table = raw['_default'] ?? {};
    return { records: Object.values(table) as CacheDbRecord[], corrupted: 0 };
  } catch {
    return recoverDbRecords(text);
  }
}

/**
 * Best-effort recovery for a db.json that failed to parse as a whole. Walks
 * the raw text of the "_default" table by bracket/brace depth (ignoring
 * braces inside strings) so each top-level record can be sliced out and
 * parsed on its own; a record that's incomplete or otherwise unparseable is
 * dropped and counted rather than failing the whole file.
 */
function recoverDbRecords(text: string): ReadCacheRecordsResult {
  const marker = '"_default"';
  const markerIdx = text.indexOf(marker);
  const objStart = markerIdx === -1 ? -1 : text.indexOf('{', markerIdx + marker.length);
  if (objStart === -1) {
    return { records: [], corrupted: 1 };
  }

  const { entries, closed } = splitDbEntries(text, objStart);
  const records: CacheDbRecord[] = [];
  let corrupted = closed ? 0 : 1;
  for (const entryText of entries) {
    try {
      records.push(JSON.parse(entryText) as CacheDbRecord);
    } catch {
      corrupted++;
    }
  }
  return { records, corrupted };
}

/**
 * Scans a `{...}` object's raw text starting at `objStart` (the position of
 * its opening brace) and slices out the text of each top-level value, e.g.
 * given `{"1": {...}, "2": {...}}` returns the two `{...}` value snippets.
 * Depth tracking means a record's own nested objects/arrays don't confuse
 * the boundary detection. `closed` is false when the text ends before the
 * object's matching closing brace is reached (i.e. it was truncated).
 */
function splitDbEntries(text: string, objStart: number): { entries: string[]; closed: boolean } {
  const entries: string[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let entryStart = -1;

  for (let i = objStart; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      if (depth === 1 && entryStart === -1) {
        entryStart = i;
      }
      depth++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        return { entries, closed: true };
      }
      if (depth === 1 && entryStart !== -1) {
        entries.push(text.slice(entryStart, i + 1));
        entryStart = -1;
      }
    }
  }
  return { entries, closed: false };
}

/** Records for requests that have finished downloading (mirrors QueryCache.cached_queries). */
export function completedRecords(records: CacheDbRecord[]): CacheDbRecord[] {
  return records.filter((r) => r.request_id && r.status !== 'SUBMITTED');
}

/** Records still awaiting download (mirrors QueryCache.queries_in_state("SUBMITTED")). */
export function submittedRecords(records: CacheDbRecord[]): CacheDbRecord[] {
  return records.filter((r) => r.request_id && r.status === 'SUBMITTED');
}

// The Python client also creates UUID directories for requests it never
// commits to TinyDB. Never infer a request from an arbitrary folder name.
const requestDirectory = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export function listCacheDirectories(cachePath: string): string[] {
  try {
    return fs.readdirSync(cachePath, { withFileTypes: true })
      .filter(e => e.isDirectory() && requestDirectory.test(e.name))
      .map(e => e.name);
  } catch {
    return [];
  }
}

const repairMessage = 'Cache deletion disabled. Back up and repair .servicex/db.json, then refresh.';

async function database(root: string) {
  const file = path.join(root, '.servicex', 'db.json');
  const text = await fs.promises.readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}';
    throw new Error(repairMessage);
  });
  try {
    const raw = JSON.parse(text);
    const table: Record<string, CacheDbRecord> = raw._default ?? {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        typeof table !== 'object' || Array.isArray(table) || raw._default === null) throw new Error();
    return { file, raw, table };
  } catch {
    throw new Error(repairMessage);
  }
}

export async function validateDatabase(root: string): Promise<void> {
  await database(root);
}

export interface RemovalResult { removed: number; failed: string[] }

/** Only remove direct request children of this cache. Re-read the database
 * after filesystem work so records added during a long cleanup survive. */
export async function deleteCacheRecords(
  root: string, ids: string[], keepLabels: boolean, report?: (id: string) => void
): Promise<RemovalResult> {
  const { table } = await database(root);
  const records = new Map(Object.values(table).map(r => [r.request_id, r]));
  const removed = new Set<string>();
  const failed: string[] = [];
  for (const id of new Set(ids)) {
    report?.(id);
    const record = records.get(id);
    const target = path.resolve(root, id);
    if (!id || id.startsWith('.') || /[\\/]/.test(id) || path.dirname(target) !== path.resolve(root) ||
        (record?.data_dir && path.isAbsolute(String(record.data_dir)) &&
          path.resolve(String(record.data_dir)) !== target)) {
      failed.push(id);
      continue;
    }
    if (!record && !requestDirectory.test(id)) {
      if (fs.existsSync(target)) failed.push(id);
      continue;
    }
    try {
      const stat = await fs.promises.lstat(target).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (stat && !stat.isDirectory()) throw new Error('Unexpected cache entry');
      if (stat) await fs.promises.rm(target, { recursive: true });
      if (stat || record) removed.add(id);
    } catch {
      failed.push(id);
    }
  }
  if (removed.size) {
    const latest = await database(root);
    let changed = false;
    for (const [key, record] of Object.entries(latest.table)) {
      if (record.request_id && removed.has(record.request_id)) {
        delete latest.table[key];
        changed = true;
      }
    }
    if (changed) {
      const tmp = latest.file + '.tmp-' + process.pid + '-' + Date.now();
      try {
        await fs.promises.writeFile(tmp, JSON.stringify(latest.raw), { flag: 'wx', mode: 0o600 });
        await fs.promises.rename(tmp, latest.file);
      } finally {
        await fs.promises.unlink(tmp).catch(() => undefined);
      }
    }
    if (!keepLabels) {
      const labels = readLabels(root);
      let dirty = false;
      for (const id of removed) {
        if (Object.hasOwn(labels, id)) {
          delete labels[id];
          dirty = true;
        }
      }
      if (dirty) writeLabels(root, labels);
    }
  }
  return { removed: removed.size, failed };
}

const LABELS_FILENAME = 'labels.json';

function labelsPath(cachePath: string): string {
  return path.join(cachePath, '.servicex', LABELS_FILENAME);
}

/**
 * Reads the extension's own request_id -> label map from
 * `<cachePath>/.servicex/labels.json`. This file belongs entirely to the
 * extension - unlike db.json, the servicex Python client never reads or
 * writes it - so a missing or unreadable file just means "no labels set
 * yet"; there's no truncated-write recovery to do here the way there is for
 * db.json.
 */
export function readLabels(cachePath: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(labelsPath(cachePath), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Writes `labels` via a temp file + rename rather than a direct
 * writeFileSync, so a crash mid-write can't leave labels.json truncated the
 * way db.json can be - there's no recovery logic for this file, so it's
 * simpler to just not have that failure mode.
 */
function writeLabels(cachePath: string, labels: Record<string, string>): void {
  const dir = path.join(cachePath, '.servicex');
  fs.mkdirSync(dir, { recursive: true });
  const target = labelsPath(cachePath);
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(labels));
  fs.renameSync(tmpPath, target);
}

/**
 * Sets one request's label, or clears it when `label` is undefined or blank
 * (rather than storing an empty string) - so "no label" reads the same way
 * whether a label was never set or was explicitly cleared. A clear that
 * matches nothing already there is a no-op, not a write, since most requests
 * never get a label and bulk cleanup also updates this map.
 */
export function setLabel(cachePath: string, requestId: string, label: string | undefined): void {
  const labels = readLabels(cachePath);
  const trimmed = label?.trim();
  if (trimmed) {
    if (labels[requestId] === trimmed) {
      return;
    }
    labels[requestId] = trimmed;
  } else {
    if (!(requestId in labels)) {
      return;
    }
    delete labels[requestId];
  }
  writeLabels(cachePath, labels);
}

interface Scan {
  sizeBytes: number;
  fileCount: number;
  files: string[];
  unavailable: boolean;
}

// Concurrent consumers share a walk. Never retain paths after the scan settles.
const scans = new Map<string, Promise<Scan>>();
export function scanDirectory(dir: string): Promise<Scan> {
  const pending = scans.get(dir);
  if (pending) return pending;
  const scan = walkDirectory(dir).finally(() => scans.delete(dir));
  scans.set(dir, scan);
  return scan;
}

async function walkDirectory(dir: string): Promise<Scan> {
  const result: Scan = { sizeBytes: 0, fileCount: 0, files: [], unavailable: false };
  const queue = [dir];
  while (queue.length) {
    const parent = queue.pop()!;
    const entries = await fs.promises.readdir(parent, { withFileTypes: true }).catch(() => {
      result.unavailable = true;
      return [];
    });
    let next = 0;
    async function worker() {
      while (next < entries.length) {
        const entry = entries[next++];
        const full = path.join(parent, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.')) queue.push(full);
        if (!entry.isFile()) continue;
        const stat = await fs.promises.stat(full).catch(() => undefined);
        if (!stat) {
          result.unavailable = true;
          continue;
        }
        result.sizeBytes += stat.size;
        if (!entry.name.startsWith('.') && !/\.(part|partial|tmp|download|[a-f0-9]{8})$/i.test(entry.name)) {
          result.files.push(full);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, entries.length) }, worker));
  }
  result.fileCount = result.files.length;
  return result;
}

export function outputPaths(dir: string, files: string[], manifest?: string[]): string[] {
  if (!manifest?.length) return files;
  const expected = new Set(manifest.map(file => path.resolve(dir, file)));
  return files.filter(file => expected.has(path.resolve(file)));
}
