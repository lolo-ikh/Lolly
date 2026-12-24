import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type LollyConfig = {
  host: string;
  model: string;
  partnerModel: string;
  workdir: string;
  workdirExplicit: boolean;
  workspacesRoot: string;
  sessionId: string | null;
  maxSteps: number;
  maxRetries: number;
  autoCheck: boolean;
  temperature: number;
  topP: number;
  repeatPenalty: number;
  numCtx: number;
  keepAlive: string;
  timeoutMs: number;
  historyFile: string;
  historyExplicit: boolean;
  autoApprove: boolean;
  logToolCalls: boolean;
};

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;

  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const fileEnv = readEnvFile(path.resolve(process.cwd(), '.env'));

const env = (key: string, fallback: string): string =>
  process.env[key] ?? fileEnv[key] ?? fallback;

const num = (key: string, fallback: number): number => {
  const parsed = Number(env(key, String(fallback)));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const bool = (key: string, fallback: boolean): boolean => {
  const value = env(key, String(fallback)).toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(value);
};

const workdirSetting = env('LOLLY_WORKDIR', '');
const explicitWorkdir =
  workdirSetting && workdirSetting !== '.' ? path.resolve(process.cwd(), workdirSetting) : null;
const historySetting = env('LOLLY_HISTORY', '');
const historyExplicit = Boolean(historySetting);
const initialWorkdir = explicitWorkdir ?? process.cwd();

export const config: LollyConfig = {
  host: env('OLLAMA_HOST', 'http://127.0.0.1:11434').replace(/\/+$/, ''),
  model: env('LOLLY_MODEL', 'qwen2.5:7b'),
  partnerModel: env('LOLLY_PARTNER_MODEL', '').trim(),
  workdir: initialWorkdir,
  workdirExplicit: Boolean(explicitWorkdir),
  workspacesRoot: path.resolve(process.cwd(), env('LOLLY_WORKSPACES_ROOT', 'workspaces')),
  sessionId: null,
  maxSteps: Math.max(1, Math.floor(num('LOLLY_MAX_STEPS', 30))),
  maxRetries: Math.max(1, Math.min(10, Math.floor(num('LOLLY_MAX_RETRIES', 3)))),
  autoCheck: bool('LOLLY_AUTO_CHECK', true),
  temperature: num('LOLLY_TEMPERATURE', 0.1),
  topP: Math.min(1, Math.max(0.1, num('LOLLY_TOP_P', 0.9))),
  repeatPenalty: Math.min(2, Math.max(1, num('LOLLY_REPEAT_PENALTY', 1.1))),
  numCtx: Math.max(2048, Math.floor(num('LOLLY_NUM_CTX', 4096))),
  keepAlive: env('LOLLY_KEEP_ALIVE', '10m'),
  timeoutMs: num('LOLLY_TIMEOUT_MS', 240_000),
  historyFile: historyExplicit
    ? path.resolve(process.cwd(), historySetting)
    : path.join(initialWorkdir, '.lolly/history.json'),
  historyExplicit,
  autoApprove: bool('LOLLY_AUTO_APPROVE', false),
  logToolCalls: bool('LOLLY_LOG_TOOL_CALLS', true),
};

/** Change the workspace and keep the default memory file inside it. */
export function setWorkdir(next: string): void {
  config.workdir = path.resolve(process.cwd(), next);
  if (!config.historyExplicit) {
    config.historyFile = path.join(config.workdir, '.lolly/history.json');
  }
}

function writeSessionMetadata(dir: string, id: string, createdAt: string): void {
  const metaDir = path.join(dir, '.lolly');
  fs.mkdirSync(metaDir, { recursive: true });
  const file = path.join(metaDir, 'session.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(
      file,
      JSON.stringify({ id, createdAt, workspace: dir }, null, 2) + '\n',
      'utf8',
    );
  }
}

function enterSession(id: string): string {
  const dir = path.join(config.workspacesRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  setWorkdir(dir);
  config.workdirExplicit = false;
  // A conversation always owns its own memory, even if LOLLY_HISTORY is set globally.
  config.historyExplicit = false;
  config.historyFile = path.join(dir, '.lolly/history.json');
  config.sessionId = id;
  writeSessionMetadata(dir, id, new Date().toISOString());
  // A chat can work in a folder of your choice; its history stays with the chat.
  const folder = sessionFolder(id);
  if (folder && isDirectory(folder)) config.workdir = folder;
  return config.workdir;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function metadataFile(id: string): string {
  return path.join(config.workspacesRoot, id, '.lolly/session.json');
}

function readMetadata(id: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(metadataFile(id), 'utf8'));
  } catch {
    return {};
  }
}

export function sessionMeta(id: string): Record<string, unknown> {
  return readMetadata(id);
}

export function updateSessionMeta(id: string, patch: Record<string, unknown>): void {
  const dir = path.join(config.workspacesRoot, id, '.lolly');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    metadataFile(id),
    JSON.stringify({ ...readMetadata(id), ...patch }, null, 2) + '\n',
    'utf8',
  );
}

/** Delete a conversation workspace folder under workspacesRoot (never touches a user's external project folder). */
export function deleteSession(id: string): void {
  const sanitized = path.basename(id);
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new Error(`Invalid session id: ${id}`);
  }
  const dir = path.join(config.workspacesRoot, sanitized);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The folder chosen for this chat, or null when it uses its own. */
export function sessionFolder(id: string): string | null {
  const folder = readMetadata(id).folder;
  return typeof folder === 'string' && folder ? folder : null;
}

/** Point the open chat at another folder. An empty value goes back to its own folder. */
export function setSessionFolder(input: string): string {
  const id = config.sessionId;
  if (!id) throw new Error('No chat is open.');
  // Windows "Copy as path" wraps the path in quotes.
  const value = input.trim().replace(/^["']|["']$/g, '');
  let folder: string | null = null;
  if (value) {
    if (!path.isAbsolute(value)) throw new Error('Use a full path, like C:\\Users\\you\\project');
    folder = path.resolve(value);
    if (!isDirectory(folder)) throw new Error(`Folder not found: ${folder}`);
    if (folder === path.parse(folder).root || folder === os.homedir()) {
      throw new Error('Pick a project folder, not a whole drive or your user folder.');
    }
  }
  fs.writeFileSync(metadataFile(id), JSON.stringify({ ...readMetadata(id), folder }, null, 2) + '\n', 'utf8');
  return enterSession(id);
}

/** Create a fresh folder for a new conversation and make it the workspace. */
export function newSession(id?: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return enterSession(id ?? `${stamp}-${Math.random().toString(16).slice(2, 6)}`);
}

/** Reopen an existing conversation folder. */
export function resumeSession(id: string): string {
  const sanitized = path.basename(id);
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new Error(`Invalid session id: ${id}`);
  }
  return enterSession(sanitized);
}

export function listSessions(): string[] {
  try {
    return fs
      .readdirSync(config.workspacesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
