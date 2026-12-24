import fs from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../config.ts';
import { defineTool, toOllamaTool, validate, type Tool } from './schema.ts';
import { isIgnored, relative, resolveSafe } from './paths.ts';
import { checkFile, type FileCheckResult } from './check.ts';
import { updatePlanTool } from './plan.ts';
import { recordLessonTool } from './lessons.ts';
import { delegateTaskTool, configureDelegate } from './delegate.ts';
import { mcpManager } from './mcp.ts';
import { webFetchTool, webSearchTool } from './web.ts';
import {
  closeTerminalTool,
  listTerminalsTool,
  openTerminalTool,
  readTerminalTool,
} from './terminals.ts';

export type CheckListener = (path: string, result: FileCheckResult) => void;
export type MutationListener = (path: string, kind: 'added' | 'modified' | 'deleted', before: string, after: string) => void;
let checkListener: CheckListener | null = null;
let mutationListener: MutationListener | null = null;
export function setCheckListener(listener: CheckListener | null): void {
  checkListener = listener;
}
export function setMutationListener(listener: MutationListener | null): void {
  mutationListener = listener;
}

async function maybeCheck(file: string): Promise<string> {
  if (!config.autoCheck) return '';
  const check = await checkFile(file, config.workdir);
  if (!check) return '';
  const rel = relative(file);
  checkListener?.(rel, check);
  if (check.ok) return `\n[check ${check.checker}: OK — ${check.message}]`;
  return `\n[check ${check.checker}: ERROR — fix this before moving on]\n${check.message}`;
}

const execAsync = promisify(exec);
const MAX_OUTPUT = 24_000;

function clip(text: string): string {
  const clean = text.replace(/\0/g, '');
  if (clean.length <= MAX_OUTPUT) return clean;
  return `${clean.slice(0, MAX_OUTPUT)}\n... [truncated ${clean.length - MAX_OUTPUT} chars]`;
}

async function walk(dir: string, files: string[], depth = 0): Promise<void> {
  if (depth > 12 || files.length > 5_000) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (isIgnored(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files, depth + 1);
    else if (entry.isFile()) files.push(full);
  }
}

type ListArgs = { path: string; pattern: string; limit: number };
export const listFiles = defineTool<ListArgs>({
  name: 'list_files',
  description: 'List files in the workspace (skips node_modules, .git, dist).',
  parameters: {
    path: { type: 'string', description: 'Relative directory (default ".").', required: false, default: '.' },
    pattern: { type: 'string', description: 'Optional substring filter.', required: false },
    limit: { type: 'number', description: 'Max paths (default 200).', required: false, default: 200 },
  },
  async execute(args) {
    const dir = resolveSafe(args.path);
    const files: string[] = [];
    await walk(dir, files);
    const filtered = args.pattern
      ? files.filter((file) => file.toLowerCase().includes(String(args.pattern).toLowerCase()))
      : files;
    const limit = Math.max(1, Math.min(1_000, args.limit));
    const shown = filtered.slice(0, limit).map(relative).sort().join('\n');
    return `Workspace: ${relative(dir)}\n${filtered.length} matching files (showing ${Math.min(limit, filtered.length)}):\n${shown || '(none)'}`;
  },
});

type ReadArgs = { path: string; startLine: number; endLine: number };
export const readFile = defineTool<ReadArgs>({
  name: 'read_file',
  description: 'Read a text file with line numbers. Read before editing.',
  parameters: {
    path: { type: 'string', description: 'Relative file path.', required: true },
    startLine: { type: 'number', description: 'Start line (1-based).', required: false, default: 1 },
    endLine: { type: 'number', description: 'End line (inclusive).', required: false },
  },
  async execute(args) {
    const file = resolveSafe(args.path);
    const text = await fs.readFile(file, 'utf8');
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, args.startLine || 1);
    const end = Math.min(lines.length, args.endLine || lines.length);
    const body = lines
      .slice(start - 1, end)
      .map((line, i) => `${String(start + i).padStart(5, ' ')} | ${line}`)
      .join('\n');
    return `File: ${relative(file)} (${lines.length} lines, showing ${start}-${end})\n${clip(body)}`;
  },
});

type WriteArgs = { path: string; content: string; reason?: string };
export const writeFile = defineTool<WriteArgs>({
  name: 'write_file',
  description: 'Create or overwrite a file (auto syntax-checked).',
  parameters: {
    path: { type: 'string', description: 'Relative file path.', required: true },
    content: { type: 'string', description: 'Full file content.', required: true },
    reason: { type: 'string', description: 'Short reason.', required: false },
  },
  sideEffect: true,
  async execute(args) {
    const file = resolveSafe(args.path);
    const existed = await fs.readFile(file, 'utf8').then((text) => ({ ok: true as const, text })).catch(() => ({ ok: false as const, text: '' }));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, args.content, 'utf8');
    mutationListener?.(relative(file), existed.ok ? 'modified' : 'added', existed.text, args.content);
    const check = await maybeCheck(file);
    return `Wrote ${Buffer.byteLength(args.content, 'utf8')} bytes to ${relative(file)}${check}`;
  },
});

type EditArgs = { path: string; old_text: string; new_text: string; replace_all: boolean; reason?: string };
export const editFile = defineTool<EditArgs>({
  name: 'edit_file',
  description: 'Replace an exact text block in an existing file (auto syntax-checked).',
  parameters: {
    path: { type: 'string', description: 'Relative file path.', required: true },
    old_text: { type: 'string', description: 'Exact text to replace.', required: true },
    new_text: { type: 'string', description: 'Replacement text.', required: true },
    replace_all: { type: 'boolean', description: 'Replace all matches.', required: false, default: false },
    reason: { type: 'string', description: 'Short reason.', required: false },
  },
  sideEffect: true,
  async execute(args) {
    const file = resolveSafe(args.path);
    const before = await fs.readFile(file, 'utf8');
    if (!args.old_text) throw new Error('old_text must not be empty');

    const count = before.split(args.old_text).length - 1;
    if (count === 0) {
      throw new Error(`old_text was not found in ${relative(file)}; re-read the file and copy it exactly`);
    }
    if (count > 1 && !args.replace_all) {
      throw new Error(`old_text matches ${count} places in ${relative(file)}; add context or set replace_all=true`);
    }

    const after = args.replace_all
      ? before.split(args.old_text).join(args.new_text)
      : before.replace(args.old_text, args.new_text);
    await fs.writeFile(file, after, 'utf8');
    mutationListener?.(relative(file), 'modified', before, after);
    const check = await maybeCheck(file);
    return `Edited ${relative(file)} (${count} replacement${count === 1 ? '' : 's'})${check}`;
  },
});

type DeleteArgs = { path: string; reason: string };
export const deleteFile = defineTool<DeleteArgs>({
  name: 'delete_file',
  description:
    'Deletes a single file inside the workspace. Only use this when the user clearly asked for removal.',
  parameters: {
    path: {
      type: 'string',
      description: 'File path relative to the workspace root.',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Short reason for the deletion.',
      required: false,
    },
  },
  sideEffect: true,
  async execute(args) {
    const file = resolveSafe(args.path);
    const stat = await fs.stat(file);
    if (stat.isDirectory()) throw new Error('delete_file only deletes files, not directories');
    const before = await fs.readFile(file, 'utf8').catch(() => '');
    await fs.unlink(file);
    mutationListener?.(relative(file), 'deleted', before, '');
    return `Deleted ${relative(file)}${args.reason ? ` (${args.reason})` : ''}`;
  },
});

type MkdirArgs = { path: string };
export const createDirectory = defineTool<MkdirArgs>({
  name: 'create_directory',
  description: 'Creates a directory (and its parents) inside the workspace.',
  parameters: {
    path: {
      type: 'string',
      description: 'Directory path relative to the workspace root.',
      required: true,
    },
  },
  async execute(args) {
    const dir = resolveSafe(args.path);
    await fs.mkdir(dir, { recursive: true });
    return `Created directory ${relative(dir)}`;
  },
});

type SearchArgs = { query: string; path: string; limit: number };
export const searchFiles = defineTool<SearchArgs>({
  name: 'search_files',
  description:
    'Searches file contents in the workspace. Use a plain string, or wrap a pattern in /slashes/ for a regular expression. Returns matching lines with file and line numbers.',
  parameters: {
    query: {
      type: 'string',
      description: 'Text to find, or a regex wrapped in slashes such as /TODO|FIXME/.',
      required: true,
    },
    path: {
      type: 'string',
      description: 'Directory to search, relative to the workspace root. Defaults to ".".',
      required: false,
      default: '.',
    },
    limit: {
      type: 'number',
      description: 'Maximum matches to return. Defaults to 80.',
      required: false,
      default: 80,
    },
  },
  async execute(args) {
    const root = resolveSafe(args.path);
    const raw = args.query;
    const regex =
      raw.length > 2 && raw.startsWith('/') && raw.endsWith('/')
        ? new RegExp(raw.slice(1, -1), 'i')
        : null;
    const needle = raw.toLowerCase();
    const files: string[] = [];
    await walk(root, files);

    const hits: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && hits.length < args.limit; i++) {
        const matched = regex ? regex.test(lines[i]) : lines[i].toLowerCase().includes(needle);
        if (matched) hits.push(`${relative(file)}:${i + 1}: ${lines[i].trim()}`);
      }
      if (hits.length >= args.limit) break;
    }
    return `${hits.length} match(es) for "${raw}":\n${hits.join('\n') || '(none)'}`;
  },
});

type RunArgs = { command: string; description: string; timeoutMs: number };
export const runCommand = defineTool<RunArgs>({
  name: 'run_command',
  description: 'Run a short shell command in the workspace and return stdout, stderr, exit code.',
  parameters: {
    command: { type: 'string', description: 'Shell command.', required: true },
    description: { type: 'string', description: 'Short reason.', required: false },
    timeoutMs: { type: 'number', description: 'Timeout ms (default 120000).', required: false, default: 120_000 },
  },
  sideEffect: true,
  async execute(args) {
    try {
      const result = await execAsync(args.command, {
        cwd: config.workdir,
        timeout: Math.max(1_000, Math.min(600_000, args.timeoutMs)),
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });
      return `exit 0\n--- stdout ---\n${clip(result.stdout)}\n--- stderr ---\n${clip(result.stderr)}`;
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return `exit ${failure.code ?? 1}\n--- stdout ---\n${clip(failure.stdout ?? '')}\n--- stderr ---\n${clip(failure.stderr ?? failure.message ?? '')}`;
    }
  },
});

export const tools: Tool[] = [
  listFiles,
  readFile,
  writeFile,
  editFile,
  deleteFile,
  createDirectory,
  searchFiles,
  runCommand,
  updatePlanTool,
  recordLessonTool,
  openTerminalTool,
  readTerminalTool,
  listTerminalsTool,
  closeTerminalTool,
  webSearchTool,
  webFetchTool,
  delegateTaskTool,
];

configureDelegate({ lookup: (name) => toolByName.get(name) });

export const toolByName = new Map(tools.map((tool) => [tool.name, tool]));
export const ollamaTools = tools.map(toOllamaTool);
export const toolNames = [...toolByName.keys()];

/** Refresh dynamically discovered MCP tools into the shared agent registry. */
export function refreshToolRegistry(): void {
  for (const name of [...toolByName.keys()]) {
    if (name.startsWith('mcp__')) toolByName.delete(name);
  }
  for (const tool of mcpManager.tools()) toolByName.set(tool.name, tool);
  ollamaTools.length = 0;
  ollamaTools.push(...[...toolByName.values()].map(toOllamaTool));
  toolNames.length = 0;
  toolNames.push(...toolByName.keys());
}

export function executeTool(name: string, rawArgs: unknown): string {
  const tool = toolByName.get(name);
  if (!tool) {
    throw new Error(`Unknown tool "${name}". Available tools: ${[...toolByName.keys()].join(', ')}`);
  }
  return tool.execute(validate(tool, rawArgs));
}
