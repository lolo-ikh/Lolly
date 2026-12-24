import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  config,
  deleteSession,
  listSessions,
  newSession,
  resumeSession,
  sessionFolder,
  sessionMeta,
  setSessionFolder,
  updateSessionMeta,
} from '../config.ts';
import { Memory } from '../memory.ts';
import { listModelsInfo, pullModel } from '../model/ollama.ts';
import { askModel, assessRisk, runAgent, type AgentEvent, type Approver } from '../agent/agent.ts';
import { LessonStore } from '../lessons.ts';
import { runCodeTask } from '../workflows/code-task.ts';
import { isIgnored, relative, resolveSafe } from '../tools/paths.ts';
import {
  closeAllTerminals,
  getTerminalSummaries,
  readTerminalTailRaw,
  readTerminalText,
  stopTerminalById,
} from '../tools/terminals.ts';
import { ChangeTracker, type FileChangeRecord } from './changes.ts';
import { mcpManager } from '../tools/mcp.ts';
import { refreshToolRegistry } from '../tools/index.ts';

const execFileAsync = promisify(execFile);

type WebEventPayload =
  | Exclude<AgentEvent, { type: 'file_change' }>
  | { type: 'changes_updated'; changes: FileChangeRecord[]; totals: { files: number; added: number; removed: number } }
  | { type: 'tree_updated' }
  | { type: 'terminals_updated'; terminals: ReturnType<typeof getTerminalSummaries> }
  | { type: 'terminal_log'; id: string; output: string }
  | { type: 'approval'; id: string; name: string; args: unknown; sideEffect: boolean; reason?: string; risk?: 'low' | 'medium' | 'high' }
  | { type: 'approval_resolved'; id: string; allow: boolean; timeout?: boolean }
  | { type: 'compare_start'; id: string; models: [string, string]; prompt: string }
  | { type: 'compare_thinking'; id: string; slot: 0 | 1; model: string; text: string }
  | { type: 'compare_delta'; id: string; slot: 0 | 1; model: string; text: string }
  | { type: 'compare_done'; id: string; slot: 0 | 1; model: string; text: string; thinking?: string; error?: string }
  | { type: 'pull_progress'; model: string; status: string; percent?: number; done?: boolean; error?: string }
  | { type: 'done' };

type StreamEvent = WebEventPayload & {
  index: number;
  sessionId: string | null;
  at: string;
};

type SessionState = {
  id: string;
  memory: Memory;
  changes: ChangeTracker;
  model: string;
  partnerModel: string;
  events: StreamEvent[];
  runFirstEvent: number;
  runHistory: number;
  liveText: string;
  liveThinking: string;
  liveStatus: string;
  watcherStop: (() => void) | null;
};

type PendingApproval = {
  resolve: (allow: boolean) => void;
  timer: NodeJS.Timeout;
};

const RECOMMENDED_MODELS = [
  { name: 'qwen2.5-coder:7b', ram: '8–16 GB', note: 'Best fast coding & tool model for this laptop' },
  { name: 'qwen3:8b', ram: '8–16 GB', note: 'Thinking model with strong reasoning' },
  { name: 'gpt-oss:20b', ram: '16 GB+', note: 'Strongest local thinking (slow on CPU)' },
  { name: 'granite3.3:8b', ram: '8–16 GB', note: 'Compact tool-calling model' },
  { name: 'qwen2.5-coder:3b', ram: '8 GB', note: 'Very fast lightweight partner/helper model' },
  { name: 'llama3.2:3b', ram: '8 GB', note: 'Very fast, basic tasks & helper' },
];

const sessions = new Map<string, SessionState>();
const approvals = new Map<string, PendingApproval>();
const clients = new Set<http.ServerResponse>();
let activeId = '';
let running = false;
let nextIndex = 0;
let abort: AbortController | null = null;
let opening: Promise<SessionState> | null = null;
let pulling = false;
const terminalFingerprints = new Map<string, string>();

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../../web');

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function streamWrite(res: http.ServerResponse, event: StreamEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function broadcast(event: StreamEvent): void {
  for (const res of clients) streamWrite(res, event);
}

function pushEvent(session: SessionState, payload: WebEventPayload): StreamEvent {
  const event = Object.assign({}, payload, {
    index: nextIndex++,
    sessionId: session.id,
    at: new Date().toISOString(),
  }) as StreamEvent;

  if (payload.type === 'delta') {
    session.liveText += payload.text;
    broadcast(event);
    return event;
  }
  if (payload.type === 'thinking_delta') {
    session.liveThinking += payload.text;
    broadcast(event);
    return event;
  }
  if (payload.type === 'status') {
    session.liveStatus = payload.text;
    broadcast(event);
    return event;
  }
  if (
    payload.type === 'compare_delta' ||
    payload.type === 'compare_thinking' ||
    payload.type === 'pull_progress' ||
    payload.type === 'changes_updated' ||
    payload.type === 'tree_updated' ||
    payload.type === 'terminals_updated' ||
    payload.type === 'terminal_log'
  ) {
    broadcast(event);
    return event;
  }

  if (payload.type === 'thinking') session.liveThinking = '';
  if (payload.type === 'text' || payload.type === 'tool_call' || payload.type === 'done') {
    session.liveText = '';
    session.liveThinking = '';
  }
  if (payload.type === 'done') session.liveStatus = '';

  session.events.push(event);
  if (session.events.length > 800) session.events.shift();
  broadcast(event);
  return event;
}

function activeSession(): SessionState {
  const session = sessions.get(activeId);
  if (!session) throw new HttpError(409, 'No active conversation. Create one first.');
  return session;
}

function cleanTitle(raw: string): string {
  const stripped = raw
    .replace(/^\[(Plan & Build|Alongside)\]\s*/i, '')
    .replace(/^\/(task|along)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  return stripped.length > 48 ? `${stripped.slice(0, 47).trimEnd()}…` : stripped;
}

async function openSession(id: string): Promise<SessionState> {
  if (running) throw new HttpError(409, 'Wait for the current Lolly run to finish first.');
  const previous = activeId ? sessions.get(activeId) : null;
  previous?.watcherStop?.();
  if (previous) previous.watcherStop = null;
  if (activeId && activeId !== id) {
    closeAllTerminals();
    terminalFingerprints.clear();
  }
  resumeSession(id);
  const existing = sessions.get(id);
  const sessionDir = path.join(config.workspacesRoot, id);
  const session: SessionState = {
    id,
    memory: new Memory(),
    changes: new ChangeTracker(sessionDir, config.workdir),
    model: existing?.model ?? config.model,
    partnerModel: existing?.partnerModel ?? config.partnerModel,
    events: [],
    runFirstEvent: 0,
    runHistory: 0,
    liveText: '',
    liveThinking: '',
    liveStatus: '',
    watcherStop: null,
  };
  await Promise.all([session.memory.load(), session.changes.load()]);
  watchSession(session);
  sessions.set(id, session);
  activeId = id;
  terminalFingerprints.clear();
  terminalSummarySig = '';
  await restartMcp();
  return session;
}

function watchSession(session: SessionState): void {
  session.watcherStop?.();
  const onChange = (changes: FileChangeRecord[], totals: { files: number; added: number; removed: number }): void => {
    if (activeId !== session.id) return;
    pushEvent(session, { type: 'changes_updated', changes, totals });
    pushEvent(session, { type: 'tree_updated' });
  };
  session.watcherStop = session.changes.watch(onChange);
}

async function restartMcp(): Promise<void> {
  mcpManager.stop();
  refreshToolRegistry();
  await mcpManager.start();
  refreshToolRegistry();
}

function broadcastWorkspaceSync(session: SessionState): void {
  pushEvent(session, { type: 'changes_updated', changes: session.changes.list(), totals: session.changes.totals() });
  pushEvent(session, { type: 'tree_updated' });
  pushEvent(session, { type: 'terminals_updated', terminals: getTerminalSummaries() });
}

let terminalSummarySig = '';

/** Push live terminal status and log output to connected clients. */
function pollTerminals(): void {
  const session = sessions.get(activeId);
  if (!session || clients.size === 0) return;
  const summaries = getTerminalSummaries();
  const sig = JSON.stringify(summaries.map((t) => [t.id, t.status, t.exitCode, t.lastLine]));
  if (sig !== terminalSummarySig) {
    terminalSummarySig = sig;
    pushEvent(session, { type: 'terminals_updated', terminals: summaries });
  }
  const liveIds = new Set(summaries.map((t) => t.id));
  for (const id of liveIds) {
    const text = readTerminalTailRaw(id, 120);
    if (text === null || terminalFingerprints.get(id) === text) continue;
    terminalFingerprints.set(id, text);
    pushEvent(session, { type: 'terminal_log', id, output: text });
  }
  for (const id of [...terminalFingerprints.keys()]) {
    if (!liveIds.has(id)) terminalFingerprints.delete(id);
  }
}

async function ensureSession(): Promise<SessionState> {
  if (activeId && sessions.has(activeId)) return activeSession();
  opening ??= (async () => {
    const ids = listSessions();
    if (ids.length > 0) return openSession(ids[ids.length - 1] ?? '');
    newSession();
    return openSession(config.sessionId ?? 'web');
  })().finally(() => {
    opening = null;
  });
  return opening;
}

async function titleOf(id: string): Promise<string> {
  const meta = sessionMeta(id);
  if (typeof meta.title === 'string' && meta.title.trim()) return meta.title.trim();
  try {
    const file = path.join(config.workspacesRoot, id, '.lolly/history.json');
    const messages = JSON.parse(await fs.readFile(file, 'utf8')) as Array<{ role: string; content: string }>;
    const first = messages.find((message) => message.role === 'user');
    return first ? cleanTitle(first.content) : '';
  } catch {
    return '';
  }
}

async function lessonCount(): Promise<number> {
  const store = new LessonStore();
  await store.load();
  return store.list().length;
}

async function changesCountOf(id: string): Promise<number> {
  try {
    const file = path.join(config.workspacesRoot, id, '.lolly/changes.json');
    const arr = JSON.parse(await fs.readFile(file, 'utf8')) as unknown[];
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

async function tree(): Promise<Array<{ type: 'dir' | 'file'; path: string; size?: number }>> {
  const out: Array<{ type: 'dir' | 'file'; path: string; size?: number }> = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 12 || out.length > 2_000) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const entry of entries) {
      if (isIgnored(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push({ type: 'dir', path: relative(full) });
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        out.push({ type: 'file', path: relative(full), size: stat?.size ?? 0 });
      }
    }
  };
  await walk(config.workdir, 0);
  return out;
}

function listWindowsDrives(): Array<{ name: string; path: string }> {
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }];
  const drives: Array<{ name: string; path: string }> = [];
  for (let code = 67; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (fsSync.existsSync(root)) drives.push({ name: `${letter}:`, path: root });
    } catch {
      // Ignore inaccessible drives.
    }
  }
  return drives;
}

async function browse(input: string) {
  const cleaned = input.trim().replace(/^["']|["']$/g, '');
  const current = path.resolve(cleaned || os.homedir());
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    throw new HttpError(400, `Cannot open folder: ${current}`);
  }
  const parent = path.dirname(current);
  const home = os.homedir();
  const candidates = [
    { name: 'Desktop', path: path.join(home, 'Desktop') },
    { name: 'Documents', path: path.join(home, 'Documents') },
    { name: 'Downloads', path: path.join(home, 'Downloads') },
    { name: 'Home', path: home },
  ];
  const shortcuts = candidates.filter((item) => fsSync.existsSync(item.path));

  return {
    path: current,
    parent: parent === current ? null : parent,
    drives: listWindowsDrives(),
    folders: entries
      .filter((entry) => entry.isDirectory() && !/^[.$]/.test(entry.name) && !isIgnored(entry.name))
      .map((entry) => ({ name: entry.name, path: path.join(current, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    shortcuts,
    nativeSupported: process.platform === 'win32',
  };
}

/**
 * Open the native Windows File Explorer folder browser dialog.
 * Loads both System.Windows.Forms AND System.Drawing (required for Point/Size).
 * Falls back to Shell.Application BrowseForFolder if WinForms fails.
 */
async function openNativeFolderDialog(initialPath: string): Promise<string | null> {
  if (process.platform !== 'win32') {
    throw new HttpError(501, 'Native folder dialog is only available on Windows.');
  }
  const safeInitial = initialPath.replace(/'/g, "''");
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.Size = New-Object System.Drawing.Size(0, 0)',
    '$owner.Opacity = 0',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Show()',
    '$owner.Activate()',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "Choose a workspace folder for Lolly"',
    '$dlg.ShowNewFolderButton = $true',
    safeInitial ? `if (Test-Path -LiteralPath '${safeInitial}') { $dlg.SelectedPath = '${safeInitial}' }` : '',
    'try {',
    '  $result = $dlg.ShowDialog($owner)',
    '  if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    '} finally {',
    '  $dlg.Dispose()',
    '  $owner.Close()',
    '  $owner.Dispose()',
    '}',
  ].filter(Boolean).join('; ');

  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-STA', '-Command', script],
      { timeout: 180_000, windowsHide: true },
    );
    return stdout.trim() || null;
  } catch (err) {
    // Fallback to Shell.Application BrowseForFolder
    try {
      const shellScript = [
        '$sh = New-Object -ComObject Shell.Application',
        '$f = $sh.BrowseForFolder(0, "Choose a workspace folder for Lolly", 0)',
        'if ($f) { Write-Output $f.Self.Path }',
      ].join('; ');
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-STA', '-Command', shellScript],
        { timeout: 180_000, windowsHide: true },
      );
      return stdout.trim() || null;
    } catch {
      const detail = err instanceof Error ? err.message : String(err);
      throw new HttpError(500, `Could not open File Explorer dialog: ${detail}`);
    }
  }
}

function makeApprover(session: SessionState): Approver {
  return (name, args, sideEffect, reason) => {
    const risk = assessRisk(name, args && typeof args === 'object' ? (args as Record<string, unknown>) : {});
    // High-risk actions always need a human check, even with auto-approve enabled.
    if (!sideEffect || (config.autoApprove && risk !== 'high')) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const id = `ap_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 6)}`;
      const timer = setTimeout(() => {
        approvals.delete(id);
        pushEvent(session, { type: 'approval_resolved', id, allow: false, timeout: true });
        resolve(false);
      }, 120_000);
      approvals.set(id, { resolve, timer });
      pushEvent(session, { type: 'approval', id, name, args, sideEffect, reason, risk });
    });
  };
}

function stopRun(): void {
  if (!running) return;
  abort?.abort();
  const session = activeSession();
  for (const [id, pending] of approvals) {
    clearTimeout(pending.timer);
    approvals.delete(id);
    pushEvent(session, { type: 'approval_resolved', id, allow: false });
    pending.resolve(false);
  }
}

type RunMode = 'chat' | 'task' | 'along';

async function startRun(message: string, mode: RunMode = 'chat'): Promise<string> {
  const session = await ensureSession();
  if (running) throw new HttpError(409, 'Lolly is already working on a request.');
  if (!message.trim()) throw new HttpError(400, 'Message is required.');

  // Auto-name the chat from its first user message if it has no explicit title yet.
  const meta = sessionMeta(session.id);
  if (!meta.title && session.memory.size === 0) {
    const autoTitle = cleanTitle(message);
    if (autoTitle) updateSessionMeta(session.id, { title: autoTitle });
  }

  running = true;
  abort = new AbortController();
  session.runFirstEvent = nextIndex;
  session.runHistory = session.memory.messages.length + 1;
  session.liveText = '';
  session.liveThinking = '';
  session.liveStatus = '';
  const runId = `run_${Date.now().toString(36)}`;

  const emit = (event: AgentEvent): void => {
    if (event.type === 'file_change') {
      void session.changes.record(event.path, event.kind, event.before, event.after).then(() => {
        pushEvent(session, {
          type: 'changes_updated',
          changes: session.changes.list(),
          totals: session.changes.totals(),
        });
        pushEvent(session, { type: 'tree_updated' });
      });
      return;
    }
    pushEvent(session, event);
  };

  let job: Promise<unknown>;

  if (mode === 'along') {
    const first = session.model;
    const second = session.partnerModel || session.model;
    const cmpId = `cmp_${Date.now().toString(36)}`;
    session.memory.push({ role: 'user', content: message });
    pushEvent(session, { type: 'compare_start', id: cmpId, models: [first, second], prompt: message });
    pushEvent(session, { type: 'status', text: `Running ${first} and ${second} alongside…` });

    const runOne = async (slot: 0 | 1, modelName: string) => {
      try {
        const res = await askModel(message, modelName, {
          signal: abort!.signal,
          stream: true,
          onStage: (text) => pushEvent(session, { type: 'status', text }),
          onThinking: (text) => pushEvent(session, { type: 'compare_thinking', id: cmpId, slot, model: modelName, text }),
          onToken: (text) => pushEvent(session, { type: 'compare_delta', id: cmpId, slot, model: modelName, text }),
        });
        pushEvent(session, {
          type: 'compare_done',
          id: cmpId,
          slot,
          model: modelName,
          text: res.content,
          thinking: res.thinking || undefined,
        });
        if (res.metrics) pushEvent(session, { type: 'metrics', metrics: res.metrics });
        return { modelName, res };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        pushEvent(session, { type: 'compare_done', id: cmpId, slot, model: modelName, text: '', error: msg });
        return null;
      }
    };

    job = Promise.all([runOne(0, first), runOne(1, second)]).then(async (results) => {
      const combined = results
        .filter((r): r is { modelName: string; res: Awaited<ReturnType<typeof askModel>> } => Boolean(r))
        .map((r) => `**[${r.modelName}]**\n${r.res.content.trim()}`)
        .join('\n\n---\n\n');
      if (combined) {
        session.memory.push({ role: 'assistant', content: combined });
        await session.memory.save();
      }
    });
  } else if (mode === 'task') {
    job = runCodeTask(message, session.memory, emit, makeApprover(session), session.model, {
      partnerModel: session.partnerModel || undefined,
      signal: abort.signal,
      stream: true,
    });
  } else {
    job = runAgent(message, session.memory, emit, makeApprover(session), session.model, {
      signal: abort.signal,
      stream: true,
    });
  }

  void job
    .catch((error: unknown) => {
      pushEvent(session, {
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(async () => {
      running = false;
      await session.memory.save();
      pushEvent(session, { type: 'done' });
    });

  return runId;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk.toString();
    if (raw.length > 1_000_000) throw new HttpError(413, 'Request body too large.');
  }
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

async function serveStatic(res: http.ServerResponse, pathname: string): Promise<void> {
  const name = pathname === '/' ? 'index.html' : path.basename(pathname);
  if (!['index.html', 'app.js', 'styles.css'].includes(name)) {
    throw new HttpError(404, 'Not found.');
  }
  const file = path.join(webRoot, name);
  const body = await fs.readFile(file);
  const type = name.endsWith('.js')
    ? 'text/javascript; charset=utf-8'
    : name.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : 'text/html; charset=utf-8';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function guard(req: http.IncomingMessage): void {
  const name = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (host !== '0.0.0.0' && !['127.0.0.1', 'localhost', '[::1]', host].includes(name)) {
    throw new HttpError(403, 'Unexpected Host header.');
  }
  if (req.method === 'POST' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const pathname = url.pathname;
  const method = req.method ?? 'GET';
  guard(req);

  if (pathname === '/api/events' && method === 'GET') {
    const session = await ensureSession();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    clients.add(res);
    broadcastWorkspaceSync(session);
    if (running) {
      for (const event of session.events) {
        if (event.index >= session.runFirstEvent) streamWrite(res, event);
      }
      if (session.liveStatus) {
        streamWrite(res, {
          type: 'status',
          text: session.liveStatus,
          index: nextIndex++,
          sessionId: session.id,
          at: new Date().toISOString(),
        });
      }
      if (session.liveThinking) {
        streamWrite(res, {
          type: 'thinking_delta',
          text: session.liveThinking,
          index: nextIndex++,
          sessionId: session.id,
          at: new Date().toISOString(),
        });
      }
      if (session.liveText) {
        streamWrite(res, {
          type: 'delta',
          text: session.liveText,
          index: nextIndex++,
          sessionId: session.id,
          at: new Date().toISOString(),
        });
      }
    }
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }

  if (pathname === '/api/state' && method === 'GET') {
    const session = await ensureSession();
    const modelsInfo = await listModelsInfo();
    json(res, 200, {
      serverVersion: 2,
      activeSession: session.id,
      sessions: await Promise.all(
        listSessions().reverse().map(async (id) => {
          const folder = sessionFolder(id);
          return {
            id,
            title: await titleOf(id),
            folderName: folder ? path.basename(folder) : null,
            changesCount: await changesCountOf(id),
            active: id === session.id,
          };
        }),
      ),
      model: session.model,
      partnerModel: session.partnerModel,
      models: modelsInfo ? modelsInfo.map((m) => m.name) : [],
      modelsInfo: modelsInfo ?? [],
      recommendedModels: RECOMMENDED_MODELS,
      online: modelsInfo !== null,
      host: config.host,
      workspace: config.workdir,
      customFolder: sessionFolder(session.id),
      historySize: session.memory.size,
      autoApprove: config.autoApprove,
      autoCheck: config.autoCheck,
      maxSteps: config.maxSteps,
      numCtx: config.numCtx,
      temperature: config.temperature,
      topP: config.topP,
      repeatPenalty: config.repeatPenalty,
      keepAlive: config.keepAlive,
      lessonsCount: await lessonCount(),
      mcp: { servers: mcpManager.status(), tools: mcpManager.tools().map((t) => t.name) },
      ramGB: Math.round((os.totalmem() / 1e9) * 10) / 10,
      freeRamGB: Math.round((os.freemem() / 1e9) * 10) / 10,
      terminals: getTerminalSummaries().length,
      changesTotals: session.changes.totals(),
      running,
      pulling,
    });
    return;
  }

  if (pathname === '/api/changes' && method === 'GET') {
    const session = await ensureSession();
    json(res, 200, {
      changes: session.changes.list(),
      totals: session.changes.totals(),
    });
    return;
  }

  if (pathname === '/api/tree' && method === 'GET') {
    await ensureSession();
    json(res, 200, { workspace: config.workdir, entries: await tree() });
    return;
  }

  if (pathname === '/api/file' && method === 'GET') {
    await ensureSession();
    const target = resolveSafe(url.searchParams.get('path') ?? '');
    const stat = await fs.stat(target);
    if (!stat.isFile()) throw new HttpError(400, 'Not a file.');
    const raw = await fs.readFile(target, 'utf8');
    const limit = 400_000;
    json(res, 200, {
      path: relative(target),
      content: raw.slice(0, limit),
      truncated: raw.length > limit,
      size: stat.size,
    });
    return;
  }

  if (pathname === '/api/history' && method === 'GET') {
    const session = await ensureSession();
    const all = session.memory.messages;
    json(res, 200, { messages: running ? all.slice(0, session.runHistory) : all });
    return;
  }

  if (pathname === '/api/chat' && method === 'POST') {
    const body = await readBody(req);
    const rawMode = String(body.mode ?? 'chat');
    const mode: RunMode = rawMode === 'task' || rawMode === 'along' ? rawMode : 'chat';
    const runId = await startRun(String(body.message ?? ''), mode);
    json(res, 202, { runId, mode });
    return;
  }

  if (pathname === '/api/stop' && method === 'POST') {
    stopRun();
    json(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/clear' && method === 'POST') {
    if (running) throw new HttpError(409, 'Stop the current run first.');
    const session = await ensureSession();
    await Promise.all([session.memory.clear(), session.changes.clear()]);
    session.events = [];
    json(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/folders' && method === 'GET') {
    json(res, 200, await browse(url.searchParams.get('path') ?? ''));
    return;
  }

  if (pathname === '/api/folders/native' && method === 'POST') {
    const body = await readBody(req);
    const initial = String(body.initial ?? config.workdir);
    const selected = await openNativeFolderDialog(initial);
    json(res, 200, { path: selected });
    return;
  }

  if (pathname === '/api/folders/mkdir' && method === 'POST') {
    const body = await readBody(req);
    const parent = path.resolve(String(body.parent ?? '').trim());
    const name = String(body.name ?? '').trim();
    if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
      throw new HttpError(400, 'Enter a valid folder name.');
    }
    const target = path.join(parent, name);
    await fs.mkdir(target, { recursive: true });
    json(res, 200, { path: target });
    return;
  }

  if (pathname === '/api/session/folder' && method === 'POST') {
    if (running) throw new HttpError(409, 'Stop the current run first.');
    const session = await ensureSession();
    const body = await readBody(req);
    session.watcherStop?.();
    session.watcherStop = null;
    closeAllTerminals();
    terminalFingerprints.clear();
    terminalSummarySig = '';
    try {
      setSessionFolder(String(body.folder ?? ''));
    } catch (error) {
      watchSession(session);
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    const sessionDir = path.join(config.workspacesRoot, session.id);
    session.changes = new ChangeTracker(sessionDir, config.workdir);
    await session.changes.load();
    watchSession(session);
    config.autoApprove = false;
    await restartMcp();
    broadcastWorkspaceSync(session);
    json(res, 200, { workspace: config.workdir });
    return;
  }

  if (pathname === '/api/session/new' && method === 'POST') {
    if (running) throw new HttpError(409, 'Wait for the current Lolly run to finish first.');
    closeAllTerminals();
    newSession();
    const id = config.sessionId ?? 'web';
    await openSession(id);
    broadcastWorkspaceSync(activeSession());
    json(res, 200, { id, workspace: config.workdir });
    return;
  }

  if (pathname === '/api/session/resume' && method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id ?? '');
    if (!listSessions().includes(id)) throw new HttpError(404, `Unknown session "${id}".`);
    await openSession(id);
    broadcastWorkspaceSync(activeSession());
    json(res, 200, { id, workspace: config.workdir });
    return;
  }

  if (pathname === '/api/session/rename' && method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id ?? activeId);
    const title = String(body.title ?? '').trim().slice(0, 80);
    if (!listSessions().includes(id)) throw new HttpError(404, `Unknown session "${id}".`);
    updateSessionMeta(id, { title: title || undefined });
    json(res, 200, { id, title });
    return;
  }

  if (pathname === '/api/session/delete' && method === 'POST') {
    if (running) throw new HttpError(409, 'Stop the current run first.');
    const body = await readBody(req);
    const id = String(body.id ?? '');
    if (!listSessions().includes(id)) throw new HttpError(404, `Unknown session "${id}".`);
    sessions.get(id)?.watcherStop?.();
    deleteSession(id);
    sessions.delete(id);
    if (activeId === id) {
      activeId = '';
      terminalFingerprints.clear();
      terminalSummarySig = '';
      await ensureSession();
    }
    json(res, 200, { ok: true, activeSession: activeId });
    return;
  }

  if (pathname === '/api/model' && method === 'POST') {
    const session = await ensureSession();
    const body = await readBody(req);
    const model = String(body.model ?? '').trim();
    if (!model) throw new HttpError(400, 'Model is required.');
    session.model = model;
    json(res, 200, { model });
    return;
  }

  if (pathname === '/api/partner-model' && method === 'POST') {
    const session = await ensureSession();
    const body = await readBody(req);
    session.partnerModel = String(body.model ?? '').trim();
    json(res, 200, { partnerModel: session.partnerModel });
    return;
  }

  if (pathname === '/api/numctx' && method === 'POST') {
    const body = await readBody(req);
    const next = Math.floor(Number(body.numCtx));
    if (![2048, 4096, 8192, 16384, 32768].includes(next)) {
      throw new HttpError(400, 'Choose 2048, 4096, 8192, 16384, or 32768.');
    }
    config.numCtx = next;
    json(res, 200, { numCtx: config.numCtx });
    return;
  }

  if (pathname === '/api/options' && method === 'POST') {
    const body = await readBody(req);
    if (body.numCtx !== undefined) {
      const next = Math.floor(Number(body.numCtx));
      if (![2048, 4096, 8192, 16384, 32768].includes(next)) {
        throw new HttpError(400, 'Choose 2048, 4096, 8192, 16384, or 32768.');
      }
      config.numCtx = next;
    }
    if (body.temperature !== undefined) {
      const next = Number(body.temperature);
      if (!Number.isFinite(next) || next < 0 || next > 2) throw new HttpError(400, 'Temperature must be 0–2.');
      config.temperature = next;
    }
    if (body.topP !== undefined) {
      const next = Number(body.topP);
      if (!Number.isFinite(next) || next < 0.1 || next > 1) throw new HttpError(400, 'top_p must be 0.1–1.');
      config.topP = next;
    }
    if (body.repeatPenalty !== undefined) {
      const next = Number(body.repeatPenalty);
      if (!Number.isFinite(next) || next < 1 || next > 2) throw new HttpError(400, 'repeat_penalty must be 1–2.');
      config.repeatPenalty = next;
    }
    if (body.keepAlive !== undefined) {
      const next = String(body.keepAlive).trim();
      if (!/^(\d+(?:m|h)|-1)$/.test(next)) throw new HttpError(400, 'keep_alive must be like 10m, 1h, or -1.');
      config.keepAlive = next;
    }
    json(res, 200, {
      numCtx: config.numCtx,
      temperature: config.temperature,
      topP: config.topP,
      repeatPenalty: config.repeatPenalty,
      keepAlive: config.keepAlive,
    });
    return;
  }

  if (pathname === '/api/models/pull' && method === 'POST') {
    if (pulling) throw new HttpError(409, 'Another model download is already running.');
    const session = await ensureSession();
    const body = await readBody(req);
    const model = String(body.model ?? '').trim();
    if (!model) throw new HttpError(400, 'Model name is required.');
    pulling = true;
    void pullModel(model, (progress) => {
      pushEvent(session, {
        type: 'pull_progress',
        model,
        status: progress.status,
        percent: progress.percent,
        done: progress.done,
      });
    })
      .then(() => {
        pushEvent(session, { type: 'pull_progress', model, status: 'ready', percent: 100, done: true });
      })
      .catch((error: unknown) => {
        pushEvent(session, {
          type: 'pull_progress',
          model,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        pulling = false;
      });
    json(res, 202, { model });
    return;
  }

  if (pathname === '/api/mcp' && method === 'GET') {
    json(res, 200, { servers: mcpManager.status(), tools: mcpManager.tools().map((t) => t.name) });
    return;
  }

  if (pathname === '/api/mcp/restart' && method === 'POST') {
    if (running) throw new HttpError(409, 'Stop the current run first.');
    await restartMcp();
    json(res, 200, { servers: mcpManager.status(), tools: mcpManager.tools().map((t) => t.name) });
    return;
  }

  if (pathname === '/api/terminals' && method === 'GET') {
    json(res, 200, { terminals: getTerminalSummaries() });
    return;
  }

  if (pathname === '/api/terminals/read' && method === 'GET') {
    const id = url.searchParams.get('id') ?? '';
    json(res, 200, { id, output: readTerminalText(id, 100) });
    return;
  }

  if (pathname === '/api/terminals/stop' && method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id ?? '');
    json(res, 200, { result: stopTerminalById(id) });
    return;
  }

  if (pathname === '/api/autoapprove' && method === 'POST') {
    const body = await readBody(req);
    config.autoApprove = Boolean(body.enabled);
    json(res, 200, { autoApprove: config.autoApprove });
    return;
  }

  if (pathname === '/api/approve' && method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id ?? '');
    const pending = approvals.get(id);
    if (!pending) throw new HttpError(404, 'Approval request expired or is unknown.');
    clearTimeout(pending.timer);
    approvals.delete(id);
    const allow = Boolean(body.allow);
    const session = activeSession();
    pushEvent(session, { type: 'approval_resolved', id, allow });
    pending.resolve(allow);
    json(res, 200, { ok: true });
    return;
  }

  if (method === 'GET' && !pathname.startsWith('/api/')) {
    await serveStatic(res, pathname);
    return;
  }

  throw new HttpError(404, 'Not found.');
}

const port = Number(process.env.LOLLY_WEB_PORT ?? 5173);
const host = process.env.LOLLY_WEB_HOST ?? '127.0.0.1';

const server = http.createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    json(res, status, { error: message });
  });
});

server.listen(port, host, () => {
  void restartMcp();
  setInterval(pollTerminals, 700).unref?.();
  process.stdout.write(
    `Lolly UI v2 listening at http://${host}:${port} (model=${config.model}, ctx=${config.numCtx}, maxSteps=${config.maxSteps})\n`,
  );
});
