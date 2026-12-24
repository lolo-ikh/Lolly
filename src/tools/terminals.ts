import { spawn, execSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { defineTool } from './schema.ts';

interface TerminalSession {
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  logFile: string;
  child: ChildProcess;
  status: 'running' | 'exited';
  exitCode: number | null;
}

const sessions = new Map<string, TerminalSession>();
let counter = 0;

function sessionDir(): string {
  const dir = path.join(config.workdir, '.lolly', 'terminals');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function direction(session: TerminalSession): string {
  return session.status === 'running'
    ? `running (pid ${session.child.pid ?? '?'})`
    : `exited (code ${session.exitCode ?? 0})`;
}

function tailOf(file: string, lines: number): string {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return '(log not readable yet)';
  }
  const all = text.split(/\r?\n/).filter((line, i, arr) => line.length > 0 || i < arr.length - 1);
  const tail = all.slice(-lines).join('\n');
  return tail || '(no output yet)';
}

function start(command: string): TerminalSession {
  const id = `t${Date.now().toString(36)}${(counter++).toString(36)}`;
  const logFile = path.join(sessionDir(), `${id}.log`);
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(command, {
    cwd: config.workdir,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);

  const session: TerminalSession = {
    id,
    command,
    cwd: config.workdir,
    startedAt: new Date().toISOString(),
    logFile,
    child,
    status: 'running',
    exitCode: null,
  };
  child.on('exit', (code) => {
    session.status = 'exited';
    session.exitCode = code;
  });
  child.on('error', (error) => {
    fs.appendFileSync(logFile, `\n[spawn error] ${error.message}\n`);
    session.status = 'exited';
    session.exitCode = 1;
  });
  sessions.set(id, session);
  return session;
}

function read(id: string, lines: number): string {
  const session = sessions.get(id);
  if (!session) {
    return `Unknown terminal "${id}". Available: ${[...sessions.keys()].join(', ') || '(none)'}`;
  }
  if (session.child.exitCode !== null && session.status === 'running') {
    session.status = 'exited';
    session.exitCode = session.child.exitCode;
  }
  return (
    `Terminal ${id}: ${direction(session)}\n` +
    `Command: ${session.command}\n` +
    `Workspace: ${session.cwd}\n` +
    `--- last ${lines} line(s) ---\n${tailOf(session.logFile, lines)}`
  );
}

function stop(id: string): string {
  const session = sessions.get(id);
  if (!session) return `Unknown terminal "${id}". Available: ${[...sessions.keys()].join(', ') || '(none)'}`;
  if (session.status === 'exited' || session.child.exitCode !== null) {
    session.status = 'exited';
    session.exitCode = session.child.exitCode ?? session.exitCode;
    return `Terminal ${id} had already exited (code ${session.exitCode ?? 0})`;
  }
  const pid = session.child.pid;
  if (pid) {
    try {
      if (process.platform === 'win32') {
        try {
          execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore', windowsHide: true });
        } catch {
          session.child.kill('SIGTERM');
        }
      } else {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          session.child.kill('SIGTERM');
        }
      }
    } catch (error) {
      return `Could not stop terminal ${id}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  session.status = 'exited';
  return `Stopped terminal ${id} (${session.command})`;
}

function list(): string {
  if (sessions.size === 0) return 'No open terminals.';
  return [...sessions.values()]
    .map((session) => {
      const last = tailOf(session.logFile, 1).replace(/\s+/g, ' ').slice(0, 100);
      return `${session.id}: ${direction(session)} | ${session.command} | ${last}`;
    })
    .join('\n');
}

export interface TerminalSummary {
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  pid: number | null;
  lastLine: string;
}

export function getTerminalSummaries(): TerminalSummary[] {
  return [...sessions.values()].map((session) => {
    if (session.child.exitCode !== null && session.status === 'running') {
      session.status = 'exited';
      session.exitCode = session.child.exitCode;
    }
    return {
      id: session.id,
      command: session.command,
      cwd: session.cwd,
      startedAt: session.startedAt,
      status: session.status,
      exitCode: session.exitCode,
      pid: session.child.pid ?? null,
      lastLine: tailOf(session.logFile, 1).replace(/\s+/g, ' ').slice(0, 140),
    };
  });
}

export function readTerminalText(id: string, lines = 80): string {
  return read(id, lines);
}

/** Raw trailing log output for live UI streaming (no header/status wrapper). */
export function readTerminalTailRaw(id: string, lines = 80): string | null {
  const session = sessions.get(id);
  return session ? tailOf(session.logFile, lines) : null;
}

export function stopTerminalById(id: string): string {
  return stop(id);
}

/** Kill every terminal belonging to the current conversation (called on workspace switch/exit). */
export function closeAllTerminals(): string {
  const ids = [...sessions.keys()];
  if (ids.length === 0) return 'No terminals to close.';
  const result = ids.map(stop).join('\n');
  sessions.clear();
  return result;
}

export const openTerminalTool = defineTool<{
  command: string;
  description: string;
  initialWaitMs: number;
}>({
  name: 'open_terminal',
  description:
    'Starts a long-running command (dev server, test watcher, debug session) in a background terminal and returns its output. Use this instead of run_command when the process should keep running. Always call read_terminal afterwards to check that it started successfully.',
  parameters: {
    command: {
      type: 'string',
      description: 'Shell command to start, e.g. "npm run dev" or "python -m http.server 8000".',
      required: true,
    },
    description: {
      type: 'string',
      description: 'One-line reason for opening this terminal.',
      required: false,
    },
    initialWaitMs: {
      type: 'number',
      description: 'Milliseconds to wait before returning the first output. Defaults to 500.',
      required: false,
      default: 500,
    },
  },
  sideEffect: true,
  async execute(args) {
    const session = start(args.command);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(5000, args.initialWaitMs))));
    return (
      `Opened terminal ${session.id} in ${session.cwd}.\n` +
      read(session.id, 25)
    );
  },
});

export const readTerminalTool = defineTool<{
  terminal_id: string;
  lines: number;
}>({
  name: 'read_terminal',
  description:
    'Reads the latest output and status (running/exited, exit code) of a terminal opened with open_terminal. Use this to check server readiness, test results, and errors, then decide what to do next. Omit terminal_id to list all terminals.',
  parameters: {
    terminal_id: {
      type: 'string',
      description: 'Terminal id returned by open_terminal, e.g. "t1h2p3x0".',
      required: false,
    },
    lines: {
      type: 'number',
      description: 'Number of trailing lines to return. Defaults to 60.',
      required: false,
      default: 60,
    },
  },
  execute(args) {
    return args.terminal_id ? read(args.terminal_id, args.lines) : list();
  },
});

export const closeTerminalTool = defineTool<{ terminal_id: string }>({
  name: 'close_terminal',
  description:
    'Stops a background terminal and its child processes. Use it when a server or watcher is no longer needed, or after a failed debug attempt.',
  parameters: {
    terminal_id: {
      type: 'string',
      description: 'Terminal id returned by open_terminal.',
      required: true,
    },
  },
  sideEffect: true,
  execute(args) {
    return stop(args.terminal_id);
  },
});

export const listTerminalsTool = defineTool<Record<string, never>>({
  name: 'list_terminals',
  description: 'Lists all background terminals with their status, command and last output line.',
  parameters: {},
  execute() {
    return list();
  },
});
