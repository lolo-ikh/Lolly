import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { defineTool, type Args, type ParamDef, type Tool, type ValueType } from './schema.ts';

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface McpConfig {
  mcpServers?: Record<string, McpServerConfig>;
}

export interface McpStatus {
  name: string;
  status: 'starting' | 'ready' | 'error';
  tools: string[];
  error?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const NAME_RE = /[^a-zA-Z0-9_-]/g;
const MAX_TOOLS_PER_SERVER = 40;

function normalizeType(raw: unknown): ValueType {
  const value = Array.isArray(raw) ? raw.find((t) => t !== 'null') : raw;
  if (value === 'number' || value === 'integer') return 'number';
  if (value === 'boolean') return 'boolean';
  if (value === 'array') return 'array';
  if (value === 'object') return 'object';
  return 'string';
}

function schemaToParams(schema: Record<string, unknown>): Record<string, ParamDef> {
  const props = schema.properties && typeof schema.properties === 'object'
    ? (schema.properties as Record<string, Record<string, unknown>>)
    : {};
  const required = Array.isArray(schema.required) ? new Set(schema.required.map(String)) : new Set<string>();
  const out: Record<string, ParamDef> = {};
  for (const [key, raw] of Object.entries(props).slice(0, 40)) {
    const def = raw && typeof raw === 'object' ? raw : {};
    const items = def.items && typeof def.items === 'object'
      ? (def.items as Record<string, unknown>)
      : null;
    out[key] = {
      type: normalizeType(def.type),
      description: typeof def.description === 'string' ? def.description : '',
      required: required.has(key),
      enum: Array.isArray(def.enum) ? def.enum.map(String) : undefined,
      items: items ? { type: normalizeType(items.type), description: '' } : undefined,
      default: def.default,
    };
  }
  return out;
}

function loadConfig(): McpConfig {
  const candidates = [
    path.join(config.workdir, '.lolly', 'mcp.json'),
    path.join(config.workdir, 'mcp.json'),
  ];
  for (const file of candidates) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && (parsed as McpConfig).mcpServers) {
        return parsed as McpConfig;
      }
    } catch {
      // Missing or invalid config -> no MCP servers.
    }
  }
  return {};
}

function resultText(data: Record<string, unknown>): string {
  const content = Array.isArray(data.content) ? data.content : [];
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') parts.push('[image returned by MCP tool]');
    else if (block.type === 'resource') parts.push('[resource returned by MCP tool]');
  }
  if (parts.length === 0 && data.structuredContent !== undefined) {
    parts.push(JSON.stringify(data.structuredContent, null, 2));
  }
  const text = parts.join('\n') || '(MCP tool returned no content)';
  return data.isError ? `Error: ${text}` : text;
}

class McpConnection {
  name: string;
  status: 'starting' | 'ready' | 'error' = 'starting';
  error?: string;
  tools: Tool[] = [];
  private cfg: McpServerConfig;
  private child: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private buffer = '';
  private nextId = 1;

  constructor(name: string, cfg: McpServerConfig) {
    this.name = name;
    this.cfg = cfg;
  }

  private write(payload: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error('MCP process stdin is closed');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: ${method} timed out`));
      }, Math.max(1_000, Math.min(120_000, timeoutMs)));
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof data.id === 'number' ? data.id : null;
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (data.error && typeof data.error === 'object') {
      const err = data.error as { message?: string };
      entry.reject(new Error(`${this.name}: ${err.message ?? 'MCP error'}`));
    } else {
      entry.resolve((data.result && typeof data.result === 'object' ? data.result : {}) as Record<string, unknown>);
    }
  }

  async start(): Promise<void> {
    const cwd = this.cfg.cwd ? path.resolve(config.workdir, this.cfg.cwd) : config.workdir;
    const env = { ...process.env, ...(this.cfg.env ?? {}) };
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.cfg.command),
    });
    this.child = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) this.handleLine(line);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text && !this.error) this.error = text.slice(0, 300);
    });
    child.on('exit', () => this.fail('process exited'));
    child.on('error', (err) => this.fail(err.message));

    const timeout = this.cfg.timeoutMs ?? 10_000;
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'lolly', version: '0.1.0' },
    }, timeout);
    try {
      this.write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    } catch {
      // Notification is optional.
    }

    const listed = await this.request('tools/list', {}, timeout);
    const rawTools = Array.isArray(listed.tools) ? listed.tools : [];
    const connection = this;
    this.tools = rawTools.slice(0, MAX_TOOLS_PER_SERVER).map((raw) => {
      const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const remoteName = String(item.name ?? '');
      const safeName = `mcp__${this.name.replace(NAME_RE, '_')}__${remoteName.replace(NAME_RE, '_')}`;
      const safe = /^[a-zA-Z0-9_-]+$/.test(safeName);
      const params = schemaToParams(item.inputSchema && typeof item.inputSchema === 'object'
        ? (item.inputSchema as Record<string, unknown>)
        : {});
      return defineTool<Args>({
        name: safeName,
        description: typeof item.description === 'string' ? item.description.slice(0, 600) : remoteName,
        parameters: params,
        async execute(args) {
          const res = await connection.callRemote(remoteName, args);
          return resultText(res);
        },
      });
    }).filter((tool) => tool.name.startsWith('mcp__'));

    this.status = 'ready';
    this.error = undefined;
  }

  private async callRemote(name: string, args: Args): Promise<Record<string, unknown>> {
    return this.request('tools/call', { name, arguments: args }, this.cfg.timeoutMs ?? 30_000);
  }

  private fail(reason: string): void {
    this.status = 'error';
    this.error = this.error || reason;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${this.name}: ${this.error}`));
    }
    this.pending.clear();
    this.tools = [];
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.fail('stopped');
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // Ignore.
    }
    try {
      child.kill();
    } catch {
      // Ignore.
    }
  }
}

/** Manages optional MCP stdio servers discovered from .lolly/mcp.json or mcp.json. */
export class McpManager {
  private connections: McpConnection[] = [];
  private started = false;
  private starting: Promise<void> | null = null;

  async start(): Promise<void> {
    if (this.started) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.started = true;
      const cfg = loadConfig();
      const servers = Object.entries(cfg.mcpServers ?? {});
      if (servers.length === 0) return;
      await Promise.allSettled(servers.map(async ([name, server]) => {
        if (!server?.command) return;
        const conn = new McpConnection(name, server);
        this.connections.push(conn);
        try {
          await conn.start();
        } catch (error) {
          conn.status = 'error';
          conn.error = error instanceof Error ? error.message : String(error);
          conn.tools = [];
          try { conn.stop(); } catch { /* ignore */ }
        }
      }));
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  tools(): Tool[] {
    return this.connections.flatMap((c) => c.status === 'ready' ? c.tools : []);
  }

  status(): McpStatus[] {
    return this.connections.map((c) => ({
      name: c.name,
      status: c.status,
      tools: c.tools.map((t) => t.name),
      error: c.error,
    }));
  }

  stop(): void {
    for (const conn of this.connections) conn.stop();
    this.connections = [];
    this.started = false;
  }
}

export const mcpManager = new McpManager();
