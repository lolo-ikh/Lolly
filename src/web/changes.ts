import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { isIgnored } from '../tools/paths.ts';

export type ChangeKind = 'added' | 'modified' | 'deleted';

export interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
}

export interface FileChangeRecord {
  path: string;
  kind: ChangeKind;
  added: number;
  removed: number;
  diff: DiffLine[];
  updatedAt: string;
}

const MAX_DIFF_LINES = 240;
const MAX_SNAPSHOT_BYTES = 400_000;
const DEBOUNCE_MS = 180;

/** Compact LCS-free line diff (handles typical edits & file creations fast with zero deps). */
export function computeDiff(before: string, after: string): { added: number; removed: number; diff: DiffLine[] } {
  const a = before ? before.split(/\r?\n/) : [];
  const b = after ? after.split(/\r?\n/) : [];

  // Trim identical prefix & suffix so focused edits show exact changed hunks.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const diff: DiffLine[] = [];
  const ctxBefore = Math.max(0, start - 2);
  for (let i = ctxBefore; i < start; i++) {
    diff.push({ type: 'ctx', text: a[i] ?? '' });
  }

  const removed = Math.max(0, endA - start + 1);
  const added = Math.max(0, endB - start + 1);

  for (let i = start; i <= endA && diff.length < MAX_DIFF_LINES; i++) {
    diff.push({ type: 'del', text: a[i] ?? '' });
  }
  for (let i = start; i <= endB && diff.length < MAX_DIFF_LINES; i++) {
    diff.push({ type: 'add', text: b[i] ?? '' });
  }

  const ctxAfterEnd = Math.min(a.length, endA + 3);
  for (let i = endA + 1; i < ctxAfterEnd && diff.length < MAX_DIFF_LINES; i++) {
    diff.push({ type: 'ctx', text: a[i] ?? '' });
  }

  return { added, removed, diff };
}

type Snapshots = { baseline: Record<string, string>; lastAfter: Record<string, string> };

function isTextFile(name: string): boolean {
  return !/\.(png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|tar|exe|dll|so|bin|woff2?|ttf|eot|mp3|mp4|wasm)$/i.test(name);
}

/**
 * Tracks workspace changes against an in-memory baseline of file contents, and watches
 * the filesystem (recursive where supported) so external edits and terminal output also
 * produce clean cumulative diffs.
 */
export class ChangeTracker {
  private map = new Map<string, FileChangeRecord>();
  private baseline = new Map<string, string>();
  private lastAfter = new Map<string, string>();
  private file: string;
  private snapshotFile: string;
  private workspace: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(sessionDir: string, workspace = sessionDir) {
    this.file = path.join(sessionDir, '.lolly', 'changes.json');
    this.snapshotFile = path.join(sessionDir, '.lolly', 'snapshots.json');
    this.workspace = path.resolve(workspace);
  }

  private rel(absolute: string): string {
    return path.relative(this.workspace, absolute).split(path.sep).join('/');
  }

  private ignoreRel(rel: string): boolean {
    return !rel || rel.split('/').some(isIgnored);
  }

  async load(): Promise<void> {
    this.map.clear();
    this.baseline.clear();
    this.lastAfter.clear();

    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const arr = JSON.parse(raw) as FileChangeRecord[];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item?.path) this.map.set(item.path, item);
        }
      }
    } catch {
      // No changes recorded yet.
    }

    let restored = false;
    try {
      const raw = await fs.readFile(this.snapshotFile, 'utf8');
      const data = JSON.parse(raw) as Partial<Snapshots>;
      if (data.baseline && typeof data.baseline === 'object') {
        for (const [key, value] of Object.entries(data.baseline)) {
          if (typeof value === 'string') this.baseline.set(key, value);
        }
      }
      if (data.lastAfter && typeof data.lastAfter === 'object') {
        for (const [key, value] of Object.entries(data.lastAfter)) {
          if (typeof value === 'string') this.lastAfter.set(key, value);
        }
      }
      restored = this.baseline.size > 0 || this.lastAfter.size > 0;
    } catch {
      // No snapshots yet.
    }

    if (!restored) await this.snapshotWorkspace();
  }

  /** Capture the current workspace contents as the baseline for future diffs. */
  async snapshotWorkspace(): Promise<void> {
    this.baseline.clear();
    this.lastAfter.clear();
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 12) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (isIgnored(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && isTextFile(entry.name)) {
          try {
            const stat = await fs.stat(full);
            if (stat.size > MAX_SNAPSHOT_BYTES) continue;
            const text = await fs.readFile(full, 'utf8');
            if (text.includes('\0')) continue;
            this.baseline.set(this.rel(full), text);
          } catch {
            // Unreadable file; skip.
          }
        }
      }
    };
    await walk(this.workspace, 0);
    await this.saveSnapshots();
  }

  private async saveSnapshots(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.snapshotFile), { recursive: true });
      const data: Snapshots = {
        baseline: Object.fromEntries(this.baseline),
        lastAfter: Object.fromEntries(this.lastAfter),
      };
      await fs.writeFile(this.snapshotFile, JSON.stringify(data), 'utf8');
    } catch {
      // Best-effort snapshots.
    }
  }

  async save(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file, JSON.stringify([...this.map.values()], null, 2) + '\n', 'utf8');
    } catch {
      // Best-effort tracking.
    }
    await this.saveSnapshots();
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  private async applyRecord(relPath: string, kind: ChangeKind, before: string, after: string): Promise<FileChangeRecord | null> {
    const hasBaseline = this.baseline.has(relPath);
    const base = hasBaseline ? (this.baseline.get(relPath) ?? '') : before;
    const existing = this.map.get(relPath);

    // Identical to the last recorded state: no new visible change (dedupes tool + watcher events).
    if (this.lastAfter.has(relPath) && this.lastAfter.get(relPath) === after) {
      return existing;
    }

    // Created and then removed within this session: nothing left to show.
    if (!hasBaseline && base === '' && after === '') {
      this.map.delete(relPath);
      this.lastAfter.delete(relPath);
      await this.save();
      return null;
    }

    const resolvedKind: ChangeKind =
      after === ''
        ? 'deleted'
        : base === ''
          ? 'added'
          : existing?.kind === 'added' && base === ''
            ? 'added'
            : 'modified';

    const { added, removed, diff } = computeDiff(base, after);
    const entry: FileChangeRecord = {
      path: relPath,
      kind: resolvedKind,
      added,
      removed,
      diff,
      updatedAt: new Date().toISOString(),
    };
    this.map.set(relPath, entry);
    if (after === '') this.lastAfter.delete(relPath);
    else this.lastAfter.set(relPath, after);
    await this.save();
    return entry;
  }

  /** Record a mutation emitted by a Lolly tool (before/after are exact texts from the edit). */
  record(relPath: string, kind: ChangeKind, before: string, after: string): Promise<FileChangeRecord | null> {
    const clean = relPath.split(path.sep).join('/');
    if (this.ignoreRel(clean)) return Promise.resolve(null);
    return this.serialize(() => this.applyRecord(clean, kind, before, after));
  }

  /** Inspect a file on disk and record its cumulative diff against the baseline. */
  observe(absolutePath: string): Promise<FileChangeRecord | null> {
    const rel = this.rel(absolutePath);
    if (this.ignoreRel(rel) || !isTextFile(rel)) return Promise.resolve(null);
    return this.serialize(async () => {
      let after: string | null = null;
      try {
        const stat = await fs.stat(absolutePath);
        if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return null;
        after = await fs.readFile(absolutePath, 'utf8');
        if (after.includes('\0')) return null;
      } catch {
        after = null;
      }
      return this.applyRecord(
        rel,
        after === null ? 'deleted' : this.baseline.has(rel) ? 'modified' : 'added',
        this.baseline.get(rel) ?? '',
        after ?? '',
      );
    });
  }

  /**
   * Watch the workspace for external changes. Recursive fs.watch is used where available;
   * on older platforms each directory is watched individually. Returns a stop function.
   */
  watch(onUpdate: (changes: FileChangeRecord[], totals: ReturnType<ChangeTracker['totals']>) => void): () => void {
    const timers = new Map<string, NodeJS.Timeout>();
    const watchers: fsSync.FSWatcher[] = [];

    const schedule = (full: string): void => {
      const existing = timers.get(full);
      if (existing) clearTimeout(existing);
      timers.set(full, setTimeout(() => {
        timers.delete(full);
        void this.observe(full).then(() => {
          onUpdate(this.list(), this.totals());
        }).catch(() => {});
      }, DEBOUNCE_MS));
    };

    const handler = (_event: string, filename: string | null): void => {
      if (!filename) return;
      const full = path.resolve(this.workspace, filename.toString());
      const rel = this.rel(full);
      if (this.ignoreRel(rel)) return;
      schedule(full);
    };

    let recursive = false;
    try {
      watchers.push(fsSync.watch(this.workspace, { recursive: true }, handler));
      recursive = true;
    } catch {
      // Fallback: watch directories one by one.
    }

    if (!recursive) {
      const watchedDirs = new Set<string>();
      const watchDirs = async (): Promise<void> => {
        const stack = [this.workspace];
        while (stack.length && watchers.length < 400) {
          const dir = stack.pop()!;
          if (watchedDirs.has(dir)) continue;
          watchedDirs.add(dir);
          try {
            watchers.push(fsSync.watch(dir, handler));
            const entries = await fs.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isDirectory() && !isIgnored(entry.name)) stack.push(path.join(dir, entry.name));
            }
          } catch {
            // Ignore inaccessible directories.
          }
        }
      };
      void watchDirs();
    }

    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const watcher of watchers) watcher.close();
      watchers.length = 0;
    };
  }

  list(): FileChangeRecord[] {
    return [...this.map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  totals(): { files: number; added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const c of this.map.values()) {
      added += c.added;
      removed += c.removed;
    }
    return { files: this.map.size, added, removed };
  }

  get(relPath: string): FileChangeRecord | null {
    return this.map.get(relPath) ?? null;
  }

  async clear(): Promise<void> {
    this.map.clear();
    await this.snapshotWorkspace();
    await this.save();
  }
}
