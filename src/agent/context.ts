import { config } from '../config.ts';
import type { ChatMessage } from '../model/ollama.ts';

const TOOL_HEAD = 600;
const TOOL_TAIL = 250;
const RECENT_INTACT = 6;

function compactText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + 80) return text;
  return `${text.slice(0, head)}\n... [trimmed ${text.length - head - tail} chars] ...\n${text.slice(-tail)}`;
}

function compactMessage(message: ChatMessage): ChatMessage {
  if (message.role === 'tool') {
    return { ...message, content: compactText(message.content, TOOL_HEAD, TOOL_TAIL) };
  }
  const out: ChatMessage = {
    ...message,
    content: compactText(message.content, 1_600, 400),
  };
  if (out.thinking && out.thinking.length > 400) {
    out.thinking = `${out.thinking.slice(0, 400)}\n... [earlier reasoning trimmed]`;
  }
  return out;
}

/**
 * Keep the prompt small and fast for CPU inference without changing stored history.
 * Older verbose tool outputs are head/tail compacted; the newest messages stay intact.
 */
export function pruneMessages(
  messages: ChatMessage[],
  numCtx = config.numCtx,
): { messages: ChatMessage[]; compacted: boolean } {
  const budget = Math.max(8_000, Math.min(60_000, Math.round(numCtx * 2.4)));
  if (messages.length === 0) return { messages: [], compacted: false };

  const system = messages[0]?.role === 'system' ? messages[0] : null;
  const body = system ? messages.slice(1) : messages;
  const start = Math.max(0, body.length - RECENT_INTACT);
  const shouldCompact = (m: ChatMessage, i: number): boolean =>
    (m.role === 'tool' && i < body.length - 1 && m.content.length > 900) ||
    (i < start && (m.content.length > 2_000 || (m.thinking?.length ?? 0) > 400));

  const compacted = body.some(shouldCompact);
  let result = [...body.map((m, i) => (shouldCompact(m, i) ? compactMessage(m) : m))];
  const size = (list: ChatMessage[]) =>
    list.reduce((sum, m) => sum + m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);

  while (result.length > RECENT_INTACT && size(result) > budget) {
    // Remove oldest non-recent message; keep tool results paired near their assistant call.
    result.shift();
  }

  return {
    messages: system ? [system, ...result] : result,
    compacted: compacted || result.length < body.length,
  };
}
