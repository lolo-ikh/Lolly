import { config } from '../config.ts';
import { LessonStore } from '../lessons.ts';
import type { Memory } from '../memory.ts';
import { chat, type ChatMessage, type ChatMetrics, type ChatResult, type ToolCall } from '../model/ollama.ts';
import { pruneMessages } from './context.ts';
import { configureDelegate } from '../tools/delegate.ts';
import { mcpManager } from '../tools/mcp.ts';
import { ollamaTools, refreshToolRegistry, setCheckListener, setMutationListener, toolByName } from '../tools/index.ts';
import { clearPlan, setPlanListener, type PlanItem } from '../tools/plan.ts';
import { validate } from '../tools/schema.ts';
import { SYSTEM_PROMPT } from './prompt.ts';

export type AgentEvent =
  | { type: 'phase'; label: string; model?: string }
  | { type: 'status'; text: string }
  | { type: 'step'; index: number; total: number; model?: string }
  | { type: 'thinking_delta'; text: string; model?: string }
  | { type: 'thinking'; text: string; model?: string }
  | { type: 'plan'; items: PlanItem[] }
  | {
      type: 'decision';
      stage: 'analyze' | 'plan' | 'decide' | 'execute' | 'verify';
      text: string;
      confidence?: number;
      risk?: 'low' | 'medium' | 'high';
    }
  | { type: 'tool_call'; name: string; args: unknown; reason?: string; model?: string }
  | { type: 'check'; path: string; ok: boolean; checker: string; message: string }
  | { type: 'metrics'; metrics: ChatMetrics }
  | { type: 'file_change'; path: string; kind: 'added' | 'modified' | 'deleted'; before: string; after: string }
  | { type: 'tool_result'; name: string; result: string; ok?: boolean }
  | { type: 'text'; text: string; model?: string }
  | { type: 'delta'; text: string; model?: string }
  | { type: 'subagent:start'; role: string; goal: string; model: string; maxSteps: number }
  | { type: 'subagent:step'; role: string; step: number; total: number; text: string }
  | { type: 'subagent:done'; role: string; ok: boolean; result: string; steps: number }
  | { type: 'error'; message: string };

export type Approver = (
  name: string,
  args: unknown,
  sideEffect: boolean,
  reason?: string,
) => Promise<boolean>;

export type Emit = (event: AgentEvent) => void;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function summarizeAction(name: string, args: Record<string, unknown>): string {
  const target = String(args.path ?? args.command ?? args.query ?? args.terminal_id ?? '').trim();
  const labels: Record<string, string> = {
    list_files: 'Listing files',
    read_file: 'Reading',
    write_file: 'Writing',
    edit_file: 'Editing',
    delete_file: 'Deleting',
    create_directory: 'Creating folder',
    search_files: 'Searching for',
    run_command: 'Running',
    update_plan: 'Updating plan',
    open_terminal: 'Opening terminal',
    read_terminal: 'Reading terminal',
    list_terminals: 'Listing terminals',
    close_terminal: 'Closing terminal',
    web_search: 'Searching web',
    web_fetch: 'Fetching web page',
    record_lesson: 'Recording lesson',
    delegate_task: 'Delegating to',
  };
  const verb = labels[name] ?? name;
  if (name === 'delegate_task') return `${verb} ${String(args.role ?? 'agent')} (${String(args.goal ?? '').slice(0, 70)})`;
  return target ? `${verb} ${target.slice(0, 80)}` : verb;
}

function extractReason(args: Record<string, unknown>, precedingText: string): string | undefined {
  const explicit = String(args.reason ?? args.description ?? '').trim();
  if (explicit) return explicit;
  const cleaned = precedingText.replace(/\s+/g, ' ').trim();
  if (cleaned && cleaned.length <= 240 && !cleaned.includes('{"name"')) {
    return cleaned;
  }
  return undefined;
}

const DESTRUCTIVE_COMMAND =
  /(^|[\s;&|])(rm(\s|-rf|-fr)|del(\s|\/|tree)|rmdir|format|mkfs|git\s+reset\s+--hard|git\s+clean\s+-fd|taskkill|stop-process|remove-item|shutdown)/i;

/** Heuristic risk gate used by both the agent timeline and the approval prompt. */
export function assessRisk(name: string, args: Record<string, unknown>): 'low' | 'medium' | 'high' {
  if (name === 'delete_file' || name === 'close_terminal') return 'high';
  if (name === 'run_command' || name === 'open_terminal') {
    return DESTRUCTIVE_COMMAND.test(String(args.command ?? '')) ? 'high' : 'medium';
  }
  if (name === 'write_file' || name === 'edit_file') {
    const target = String(args.path ?? '');
    if (/(\.env|package(-lock)?\.json|tsconfig\.json|\.git[\/\\]|system32|windows)/i.test(target)) {
      return 'medium';
    }
  }
  return 'low';
}

/** True when a reply looks like an attempted tool call whose JSON was too broken to recover. */
export function looksLikeMalformedToolCall(text: string): boolean {
  return /"name"\s*:/.test(text) && /"(arguments|parameters)"\s*:/.test(text);
}

function isResultFailure(result: string): boolean {
  return /^(Error|Permission denied|Stopped|exit (?!0\b))/.test(result) ||
    (result.includes('[check ') && result.includes(': ERROR'));
}

function safelyParseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function decodeLooseString(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\\/g, '\\');
}

/** Pull a tool call out of near-JSON text where quotes inside values were not escaped. */
function looseToolCall(text: string): ToolCall | null {
  if (!/"(?:parameters|arguments|function)"\s*:/.test(text)) return null;
  const nameMatch = /"name"\s*:\s*"([^"]+)"/.exec(text);
  if (!nameMatch) return null;
  const name = nameMatch[1] ?? '';
  const tool = toolByName.get(name);
  if (!tool) return null;

  const args: Record<string, unknown> = {};
  for (const key of Object.keys(tool.parameters)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stringMatch = new RegExp(`"${escaped}"\\s*:\\s*"([\\s\\S]*?)"(?=\\s*[,}])`).exec(text);
    if (stringMatch) {
      args[key] = decodeLooseString(stringMatch[1] ?? '');
      continue;
    }
    const scalarMatch = new RegExp(`"${escaped}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?|true|false)`).exec(text);
    if (scalarMatch) {
      const raw = scalarMatch[1] ?? '';
      args[key] = raw === 'true' ? true : raw === 'false' ? false : Number(raw);
    }
  }

  if (Object.keys(args).length === 0) return null;
  return { id: `recovered_${Date.now().toString(36)}`, name, arguments: args };
}

function toToolCalls(parsed: unknown, offset: number): ToolCall[] {
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  const calls: ToolCall[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const raw = candidate as Record<string, unknown>;
    const nested = raw.function && typeof raw.function === 'object'
      ? (raw.function as Record<string, unknown>)
      : {};
    const name = typeof raw.name === 'string'
      ? raw.name
      : typeof nested.name === 'string'
        ? nested.name
        : '';
    if (!name || !toolByName.has(name)) continue;
    if (!('parameters' in raw) && !('arguments' in raw) && !('function' in raw)) continue;

    const rawArgs = raw.parameters ?? raw.arguments ?? nested.arguments ?? {};
    const args = typeof rawArgs === 'string' ? safelyParseObject(rawArgs) : rawArgs;
    if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
    calls.push({
      id: `recovered_${Date.now().toString(36)}_${offset + calls.length}`,
      name,
      arguments: args as Record<string, unknown>,
    });
  }
  return calls;
}

/** Find balanced JSON object/array ranges inside free-form prose, respecting strings and escapes. */
function findBalancedJsonRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') {
      i++;
      continue;
    }
    const open = ch;
    const close = ch === '{' ? '}' : ']';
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
      if (c === '"') {
        inString = true;
      } else if (c === open) {
        depth++;
      } else if (c === close) {
        depth--;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end !== -1) {
      ranges.push({ start: i, end });
      i = end;
    } else {
      i++;
    }
  }
  return ranges;
}

/**
 * Small local models (like qwen2.5-coder:7b and llama3.2:3b) frequently write prose
 * followed by one or more JSON tool calls in plain text (bare or fenced).
 * Extract ALL embedded tool calls anywhere in reply.content and strip the raw JSON
 * from the visible prose, preserving the prose sentence as the pre-action reason!
 */
export function recoverToolCalls(reply: ChatResult): ChatResult {
  if (reply.toolCalls.length > 0) return reply;

  const text = reply.content ?? '';
  if (!text.includes('{') && !text.includes('[')) return reply;

  const calls: ToolCall[] = [];
  const removeRanges: Array<{ start: number; end: number }> = [];

  // 1. Check fenced ```json ... ``` (or plain ``` ... ```) blocks first.
  const fenceRe = /```(?:json|tool_call)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRe.exec(text)) !== null) {
    const inner = (fenceMatch[1] ?? '').trim();
    if (!inner.startsWith('{') && !inner.startsWith('[')) continue;
    let found: ToolCall[] = [];
    try {
      found = toToolCalls(JSON.parse(inner), calls.length);
    } catch {
      const loose = looseToolCall(inner);
      if (loose) found = [loose];
    }
    if (found.length > 0) {
      calls.push(...found);
      removeRanges.push({ start: fenceMatch.index, end: fenceMatch.index + fenceMatch[0].length });
    }
  }

  // 2. Scan remaining text outside matched fences for bare balanced JSON objects/arrays.
  const isRemoved = (idx: number) => removeRanges.some((r) => idx >= r.start && idx < r.end);
  for (const range of findBalancedJsonRanges(text)) {
    if (isRemoved(range.start)) continue;
    const slice = text.slice(range.start, range.end);
    if (!/"name"\s*:/.test(slice)) continue;
    if (!/"(?:arguments|parameters|function)"\s*:/.test(slice)) continue;
    let found: ToolCall[] = [];
    try {
      found = toToolCalls(JSON.parse(slice), calls.length);
    } catch {
      const loose = looseToolCall(slice);
      if (loose) found = [loose];
    }
    if (found.length > 0) {
      calls.push(...found);
      removeRanges.push(range);
    }
  }

  // 3. Last-resort fallback for unclosed/near-JSON single tool call in text.
  if (calls.length === 0 && /"name"\s*:/.test(text) && /"(?:arguments|parameters|function)"\s*:/.test(text)) {
    const startIdx = text.indexOf('{');
    if (startIdx !== -1) {
      const loose = looseToolCall(text.slice(startIdx));
      if (loose) {
        calls.push(loose);
        removeRanges.push({ start: startIdx, end: text.length });
      }
    }
  }

  if (calls.length === 0) return reply;

  // Strip matched JSON blocks cleanly while preserving the prose explanation before them.
  removeRanges.sort((a, b) => a.start - b.start);
  let cleaned = '';
  let cursor = 0;
  for (const range of removeRanges) {
    if (range.start < cursor) continue;
    cleaned += text.slice(cursor, range.start);
    cursor = range.end;
  }
  cleaned += text.slice(cursor);
  // Remove leftover empty code fences if any.
  cleaned = cleaned.replace(/```(?:json)?\s*```/gi, '').replace(/\n{3,}/g, '\n\n').trim();

  return {
    content: cleaned,
    thinking: reply.thinking,
    toolCalls: calls,
    metrics: reply.metrics,
  };
}

/**
 * The core loop: prompt -> model (with thinking) -> tool calls (native or recovered) -> auto-check -> tool results -> model ... -> answer.
 */
export async function runAgent(
  input: string,
  memory: Memory,
  emit: Emit,
  approve: Approver,
  model?: string,
  options: {
    signal?: AbortSignal;
    stream?: boolean;
    maxSteps?: number;
    systemExtra?: string;
    keepPlan?: boolean;
  } = {},
): Promise<string> {
  memory.push({ role: 'user', content: input });
  await mcpManager.start();
  refreshToolRegistry();
  const { signal } = options;
  const activeModel = model ?? config.model;
  const maxSteps = options.maxSteps ?? config.maxSteps;
  const lessons = new LessonStore();
  await lessons.load();
  const lessonContext = lessons.context();
  const systemPrompt = [SYSTEM_PROMPT, options.systemExtra, lessonContext].filter(Boolean).join('\n\n');

  if (!options.keepPlan) clearPlan();
  setPlanListener((items) => emit({ type: 'plan', items }));
  setCheckListener((filePath, res) => {
    emit({ type: 'check', path: filePath, ok: res.ok, checker: res.checker, message: res.message });
    emit({
      type: 'decision',
      stage: 'verify',
      text: res.ok ? `${res.checker} passed for ${filePath}` : `${res.checker} found an error in ${filePath}: ${res.message.slice(0, 160)}`,
      confidence: res.ok ? 0.9 : 0.3,
      risk: 'low',
    });
  });
  setMutationListener((filePath, kind, before, after) =>
    emit({ type: 'file_change', path: filePath, kind, before, after }),
  );
  configureDelegate({ emit, approve, recover: recoverToolCalls });

  let consecutiveFailures = 0;

  const ask = async (strict = false): Promise<ChatResult> => {
    let seen = '';
    let sent = 0;
    let holdingJson = false;
    const onToken = (piece: string): void => {
      seen += piece;
      // Stop streaming raw text the moment a JSON tool call or fenced JSON block appears,
      // even after a prose sentence!
      if (holdingJson) return;
      const tailFromSent = seen.slice(sent);
      const jsonIdx = tailFromSent.search(/(\{\s*"name"\s*:|```json|\{"name")/i);
      const fenceIdx = tailFromSent.indexOf('```');
      const braceIdx = tailFromSent.indexOf('{');

      // Check for bare `{` that might start a JSON tool call
      if (braceIdx !== -1 && (jsonIdx !== -1 || tailFromSent.slice(braceIdx).length < 24)) {
        const before = tailFromSent.slice(0, braceIdx);
        if (before) emit({ type: 'delta', text: before, model: activeModel });
        sent += before.length;
        if (jsonIdx !== -1) holdingJson = true;
        return;
      }
      if (fenceIdx !== -1 && (tailFromSent.slice(fenceIdx, fenceIdx + 8).toLowerCase().includes('json') || tailFromSent.slice(fenceIdx).length < 8)) {
        const before = tailFromSent.slice(0, fenceIdx);
        if (before) emit({ type: 'delta', text: before, model: activeModel });
        sent += before.length;
        if (jsonIdx !== -1) holdingJson = true;
        return;
      }

      const start = seen.trimStart();
      if (!start || /^[{\[`]/.test(start)) return;
      emit({ type: 'delta', text: seen.slice(sent), model: activeModel });
      sent = seen.length;
    };
    const onThinking = (piece: string): void => {
      emit({ type: 'thinking_delta', text: piece, model: activeModel });
    };
    const strictNudge: ChatMessage[] = strict
      ? [{
          role: 'user',
          content:
            'Your last reply contained a malformed JSON tool call. Respond with exactly ONE valid JSON object and nothing else: {"name":"<tool_name>","arguments":{...}}. Escape quotes and newlines inside string values.',
        }]
      : [];
    const { messages: promptMessages } = pruneMessages(
      [{ role: 'system', content: systemPrompt }, ...memory.messages, ...strictNudge],
    );
    return recoverToolCalls(await chat(
      promptMessages,
      ollamaTools,
      {
        model: activeModel,
        signal,
        think: true,
        onToken: options.stream ? onToken : undefined,
        onThinking: options.stream ? onThinking : undefined,
        onStage: (text) => emit({ type: 'status', text }),
      },
    ));
  };

  const stopped = async (): Promise<string> => {
    const answer = 'Stopped. Anything already done is still in the workspace.';
    memory.push({ role: 'assistant', content: answer, model: activeModel });
    await memory.save();
    emit({ type: 'text', text: answer, model: activeModel });
    return answer;
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (signal?.aborted) return stopped();
      emit({ type: 'step', index: step, total: maxSteps, model: activeModel });
      emit({ type: 'status', text: step === 1 ? 'Analyzing request & workspace…' : 'Planning next action…' });
      emit({
        type: 'decision',
        stage: step === 1 ? 'analyze' : 'plan',
        text: step === 1
          ? 'Reading your request and identifying the files and checks needed before acting.'
          : 'Reviewing tool results and deciding the next concrete step.',
        confidence: Math.max(0.5, 0.85 - consecutiveFailures * 0.15),
        risk: 'low',
      });

      let reply: ChatResult;
      try {
        reply = await ask();
        if (reply.toolCalls.length === 0 && looksLikeMalformedToolCall(reply.content)) {
          emit({ type: 'status', text: 'Repairing a malformed tool call (1 retry)…' });
          emit({
            type: 'decision',
            stage: 'decide',
            text: 'The model emitted an invalid JSON tool call; retrying once with a strict format.',
            confidence: 0.6,
            risk: 'low',
          });
          reply = await ask(true);
        }
      } catch (error) {
        if (signal?.aborted) return stopped();
        const message = messageOf(error);
        emit({ type: 'error', message });
        if (step === 1) {
          memory.pop();
          return `I could not reach the model: ${message}`;
        }
        return `Model call failed after ${step - 1} step(s): ${message}`;
      }

      if (reply.metrics) {
        emit({ type: 'metrics', metrics: reply.metrics });
      }
      if (reply.thinking) {
        emit({ type: 'thinking', text: reply.thinking, model: activeModel });
      }

      if (reply.toolCalls.length === 0) {
        const answer = reply.content.trim();
        memory.push({
          role: 'assistant',
          content: answer,
          thinking: reply.thinking || undefined,
          model: activeModel,
        });
        await memory.save();
        emit({ type: 'text', text: answer, model: activeModel });
        return answer;
      }

      memory.push({
        role: 'assistant',
        content: reply.content,
        thinking: reply.thinking || undefined,
        model: activeModel,
        tool_calls: reply.toolCalls.map((call) => ({
          id: call.id,
          function: { name: call.name, arguments: call.arguments },
        })),
      });

      for (const call of reply.toolCalls) {
        const reason = extractReason(call.arguments, reply.content);
        const statusLabel = summarizeAction(call.name, call.arguments);
        const risk = assessRisk(call.name, call.arguments);
        const confidence = Math.max(0.45, Math.round((0.9 - consecutiveFailures * 0.15) * 100) / 100);
        emit({
          type: 'decision',
          stage: 'decide',
          text: reason || `${statusLabel} (confidence ${Math.round(confidence * 100)}%, ${risk} risk)`,
          confidence,
          risk,
        });
        emit({ type: 'status', text: reason ? `${statusLabel} — ${reason}` : statusLabel });
        emit({ type: 'tool_call', name: call.name, args: call.arguments, reason, model: activeModel });

        let result: string;
        const tool = toolByName.get(call.name);
        if (signal?.aborted) {
          result = 'Stopped by the user before this tool ran.';
        } else if (!tool) {
          result = `Error: unknown tool "${call.name}". Available tools: ${[...toolByName.keys()].join(', ')}`;
        } else {
          try {
            const allowed = await approve(call.name, call.arguments, Boolean(tool.sideEffect), reason);
            if (signal?.aborted) {
              result = 'Stopped by the user before this tool ran.';
            } else if (!allowed) {
              result = `Permission denied by the user for "${call.name}". Do not repeat this action unless the user asks again.`;
            } else {
              result = await tool.execute(validate(tool, call.arguments));
            }
          } catch (error) {
            result = `Error: ${messageOf(error)}`;
          }
        }

        const failed = isResultFailure(result);
        if (failed && (call.name === 'run_command' || call.name === 'write_file' || call.name === 'edit_file')) {
          consecutiveFailures++;
          if (consecutiveFailures <= config.maxRetries) {
            result += `\n[Retry ${consecutiveFailures}/${config.maxRetries}: read the error above, fix the root cause, and try again.]`;
          } else {
            result += `\n[Retry limit reached (${config.maxRetries} consecutive failures). Pause, explain what failed clearly, and suggest next steps instead of retrying blindly.]`;
          }
        } else if (!failed) {
          consecutiveFailures = 0;
        }

        emit({ type: 'tool_result', name: call.name, result, ok: !failed });
        memory.push({
          role: 'tool',
          content: result,
          tool_name: call.name,
        });
        await memory.save();
      }
    }

    const answer = `I stopped after ${maxSteps} tool steps without a final answer. The changes so far were applied; ask me to continue if needed.`;
    memory.push({ role: 'assistant', content: answer, model: activeModel });
    await memory.save();
    emit({ type: 'text', text: answer, model: activeModel });
    return answer;
  } finally {
    setPlanListener(null);
    setCheckListener(null);
    setMutationListener(null);
    configureDelegate({ emit: null, approve: null, recover: null });
  }
}

/** Same model call with tools disabled, used by planning, review, and alongside comparison. */
export async function askModel(
  prompt: string,
  model?: string,
  options: {
    signal?: AbortSignal;
    stream?: boolean;
    system?: string;
    onToken?: (piece: string) => void;
    onThinking?: (piece: string) => void;
    onStage?: (stage: string) => void;
  } = {},
): Promise<ChatResult> {
  return chat(
    [
      { role: 'system', content: options.system ?? SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    [],
    {
      model,
      signal: options.signal,
      think: true,
      onToken: options.stream ? options.onToken : undefined,
      onThinking: options.stream ? options.onThinking : undefined,
      onStage: options.onStage,
    },
  );
}
