import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.ts';
import { chat, type ChatMessage, type ChatResult, type ToolCall } from '../model/ollama.ts';
import { resolveSafe } from './paths.ts';
import { defineTool, validate, type Tool } from './schema.ts';

export type DelegateRole = 'planner' | 'researcher' | 'coder' | 'reviewer';

export type SubagentEvent =
  | { type: 'subagent:start'; role: DelegateRole; goal: string; model: string; maxSteps: number }
  | { type: 'subagent:step'; role: DelegateRole; step: number; total: number; text: string }
  | { type: 'subagent:done'; role: DelegateRole; ok: boolean; result: string; steps: number };

const ROLE_TOOLS: Record<DelegateRole, string[]> = {
  planner: ['list_files', 'read_file', 'search_files'],
  researcher: ['list_files', 'read_file', 'search_files', 'web_search', 'web_fetch'],
  coder: [
    'list_files', 'read_file', 'search_files', 'write_file', 'edit_file',
    'create_directory', 'run_command', 'record_lesson',
  ],
  reviewer: ['list_files', 'read_file', 'search_files', 'run_command'],
};

const ROLE_PROMPTS: Record<DelegateRole, string> = {
  planner:
    'You are a focused local PLANNER sub-agent. Inspect only what is needed and return a short numbered plan (max 6 steps) with exact file paths, risks, and verification checks. Do not edit files. Be concise (under 1200 chars).',
  researcher:
    'You are a focused local RESEARCHER sub-agent. Gather relevant facts from the workspace and, if useful, the public web. Return concise findings with file paths or URLs and uncertainties. Do not edit files. Be concise (under 1800 chars).',
  coder:
    'You are a focused local CODER sub-agent. Implement ONLY the assigned goal using tool calls. Keep changes minimal, verify with a short check, and end with exact files changed. Be concise (under 1800 chars).',
  reviewer:
    'You are a focused local REVIEWER sub-agent. Read the relevant files and run short checks/tests. Report concrete bugs, risks, and suggested fixes with file paths. Do not edit files. Be concise (under 1600 chars).',
};

const MAX_STEPS = 8;
const MAX_RESULT_CHARS = 2_400;
const MAX_CONTEXT_CHARS = 8_000;

type Approver = (name: string, args: unknown, sideEffect: boolean, reason?: string) => Promise<boolean>;

let emitHook: ((event: SubagentEvent) => void) | null = null;
let approveHook: Approver | null = null;
let lookupHook: ((name: string) => Tool | undefined) | null = null;
let recoverHook: ((reply: ChatResult) => ChatResult) | null = null;

/** Wired by runAgent so delegated runs share events, approvals, and JSON repair. */
export function configureDelegate(hooks: {
  emit?: (event: SubagentEvent) => void;
  approve?: Approver;
  lookup?: (name: string) => Tool | undefined;
  recover?: (reply: ChatResult) => ChatResult;
}): void {
  if (hooks.emit !== undefined) emitHook = hooks.emit;
  if (hooks.approve !== undefined) approveHook = hooks.approve;
  if (hooks.lookup !== undefined) lookupHook = hooks.lookup;
  if (hooks.recover !== undefined) recoverHook = hooks.recover;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n... [truncated ${text.length - max} chars]`;
}

function parseToolArguments(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Recover JSON tool calls from plain text without importing the agent loop. */
function recoverInlineCalls(reply: ChatResult): ChatResult {
  if (reply.toolCalls.length > 0) return reply;
  const text = reply.content ?? '';
  const ranges: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '{') { i++; continue; }
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) { end = j + 1; break; }
      }
    }
    if (end !== -1) { ranges.push({ start: i, end }); i = end; } else i++;
  }

  const calls: ToolCall[] = [];
  const removeRanges: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const slice = text.slice(range.start, range.end);
    if (!/"name"\s*:/.test(slice) || !/"(?:arguments|parameters)"\s*:/.test(slice)) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      const obj: unknown = JSON.parse(slice);
      if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed) continue;
    const name = typeof parsed.name === 'string' ? parsed.name : '';
    const args = parseToolArguments(parsed.arguments ?? parsed.parameters);
    if (!name || !args || !lookupHook?.(name)) continue;
    calls.push({ id: `sub_${Date.now().toString(36)}_${calls.length}`, name, arguments: args });
    removeRanges.push(range);
  }
  if (!calls.length) return reply;

  let cleaned = '';
  let cursor = 0;
  for (const range of removeRanges) {
    cleaned += text.slice(cursor, range.start);
    cursor = range.end;
  }
  cleaned += text.slice(cursor);
  return { ...reply, content: cleaned.trim(), toolCalls: calls };
}

async function contextBlock(files: unknown): Promise<string> {
  if (!Array.isArray(files) || files.length === 0) return '';
  const lines: string[] = [];
  let used = 0;
  for (const raw of files.slice(0, 8)) {
    const rel = String(raw ?? '').trim();
    if (!rel) continue;
    try {
      const abs = resolveSafe(rel);
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size > 120_000) {
        lines.push(`- ${rel}: ${stat.isFile() ? 'too large to inline' : 'not a file'}`);
        continue;
      }
      const content = await fs.readFile(abs, 'utf8');
      const remaining = MAX_CONTEXT_CHARS - used;
      if (remaining <= 0) break;
      const snippet = clip(content, Math.min(2_500, remaining));
      used += snippet.length;
      lines.push(`\n--- ${rel} ---\n${snippet}`);
    } catch {
      lines.push(`- ${rel}: unavailable`);
    }
  }
  return lines.length ? `\nCONTEXT FILES:${lines.join('\n')}` : '';
}

function roleModel(role: DelegateRole): string {
  if (role === 'planner' || role === 'reviewer') return config.partnerModel || config.model;
  return config.model;
}

/** Run one isolated, bounded sub-agent and return a compact report. */
export async function runDelegatedTask(args: {
  role: DelegateRole;
  goal: string;
  context_files?: string[];
  max_steps?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const role: DelegateRole = ['planner', 'researcher', 'coder', 'reviewer'].includes(args.role)
    ? args.role
    : 'planner';
  const goal = String(args.goal ?? '').trim().slice(0, 1_500);
  if (!goal) throw new Error('delegate_task requires a non-empty goal');
  const maxSteps = Math.max(1, Math.min(MAX_STEPS, Math.floor(args.max_steps || 6)));
  const model = roleModel(role);
  const allowed = new Set(ROLE_TOOLS[role]);
  const tools = role === 'researcher'
    ? [...allowed].map((name) => lookupHook?.(name)).filter((t): t is Tool => Boolean(t))
    : [...allowed].map((name) => lookupHook?.(name)).filter((t): t is Tool => Boolean(t));

  const messages: ChatMessage[] = [
    { role: 'system', content: ROLE_PROMPTS[role] },
    {
      role: 'user',
      content:
        `GOAL: ${goal}\nWORKSPACE: ${config.workdir}\n` +
        `Use relative paths. Stay strictly within the goal.${await contextBlock(args.context_files)}` +
        '\nEmit native Ollama tool_calls or a single JSON object {"name":"...","arguments":{...}} when calling tools.',
    },
  ];

  emitHook?.({ type: 'subagent:start', role, goal, model, maxSteps });
  let steps = 0;
  let answer = '';
  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (args.signal?.aborted) {
        answer = 'Sub-agent stopped by the user.';
        break;
      }
      steps = step;
      emitHook?.({
        type: 'subagent:step',
        role,
        step,
        total: maxSteps,
        text: step === 1 ? `Starting ${role} work: ${clip(goal, 140)}` : 'Reviewing tool results and continuing…',
      });
      let reply = await chat(messages, tools.map((t) => {
        const { execute: _execute, ...schema } = t;
        return schema;
      }), { model, think: false, timeoutMs: Math.min(180_000, config.timeoutMs) });
      reply = recoverHook ? recoverHook(reply) : recoverInlineCalls(reply);
      if (reply.toolCalls.length === 0) {
        answer = reply.content.trim() || '(no response)';
        break;
      }

      messages.push({
        role: 'assistant',
        content: reply.content,
        tool_calls: reply.toolCalls.map((call) => ({
          id: call.id,
          function: { name: call.name, arguments: call.arguments },
        })),
      });
      for (const call of reply.toolCalls.slice(0, 3)) {
        const tool = tools.find((t) => t.name === call.name);
        if (!tool || !allowed.has(call.name)) {
          messages.push({ role: 'tool', content: `Error: tool "${call.name}" is not allowed for this ${role}.` });
          continue;
        }
        let result: string;
        try {
          const approved = tool.sideEffect && approveHook
            ? await approveHook(call.name, call.arguments, true, `Sub-agent (${role}): ${clip(goal, 100)}`)
            : !tool.sideEffect;
          result = approved
            ? await tool.execute(validate(tool, call.arguments))
            : 'Permission denied for this sub-agent tool.';
        } catch (error) {
          result = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
        messages.push({ role: 'tool', content: clip(result, 4_000), tool_name: call.name });
      }
    }
    if (!answer) {
      answer = `Reached the ${maxSteps}-step sub-agent limit. Latest output: ${clip(
        messages.filter((m) => m.role === 'assistant').at(-1)?.content || 'No final summary yet.',
        600,
      )}`;
    }
    const result = clip(answer, MAX_RESULT_CHARS);
    emitHook?.({ type: 'subagent:done', role, ok: true, result, steps });
    return `[${role.toUpperCase()} sub-agent · ${model} · ${steps} step(s)]\n${result}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitHook?.({ type: 'subagent:done', role, ok: false, result: message, steps });
    return `[${role.toUpperCase()} sub-agent failed after ${steps} step(s)] ${clip(message, 400)}`;
  }
}

export const delegateTaskTool = defineTool<{
  role: string;
  goal: string;
  context_files: string[];
  max_steps: number;
}>({
  name: 'delegate_task',
  description:
    'Delegate a bounded task to a specialized local sub-agent (planner, researcher, coder, or reviewer). Runs sequentially with isolated short-term memory and returns a compact report. Use for parallel-friendly research, planning, or independent code review.',
  parameters: {
    role: {
      type: 'string',
      description: 'Sub-agent role: planner, researcher, coder, or reviewer.',
      required: true,
      enum: ['planner', 'researcher', 'coder', 'reviewer'],
    },
    goal: {
      type: 'string',
      description: 'A single clear, self-contained goal for the sub-agent.',
      required: true,
    },
    context_files: {
      type: 'array',
      description: 'Optional workspace-relative file paths to include as context.',
      required: false,
      items: { type: 'string', description: 'Relative file path.' },
    },
    max_steps: {
      type: 'number',
      description: 'Max tool steps (default 6, max 8).',
      required: false,
      default: 6,
    },
  },
  async execute(args) {
    return runDelegatedTask({
      role: String(args.role ?? 'planner').toLowerCase() as DelegateRole,
      goal: String(args.goal ?? ''),
      context_files: args.context_files,
      max_steps: Number(args.max_steps || 6),
    });
  },
});
