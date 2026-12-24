import { config } from '../config.ts';

export interface ToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  model?: string;
  tool_calls?: Array<{
    id?: string;
    function: { name: string; arguments: string | Record<string, unknown> };
  }>;
  tool_name?: string;
}

export interface ChatMetrics {
  model: string;
  totalMs: number;
  loadMs: number;
  promptEvalMs: number;
  promptTokens: number;
  evalMs: number;
  evalTokens: number;
  tokensPerSec: number;
  firstTokenMs: number;
  numCtx: number;
}

export interface ChatResult {
  content: string;
  thinking: string;
  toolCalls: ToolCall[];
  metrics?: ChatMetrics;
}

export interface ModelInfo {
  name: string;
  sizeBytes?: number;
  parameterSize?: string;
  quantization?: string;
  family?: string;
  loaded?: boolean;
  sizeVramBytes?: number;
}

export interface RunningModel {
  name: string;
  sizeBytes?: number;
  sizeVramBytes?: number;
  expiresAt?: string;
}

export interface PullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
  percent?: number;
  done?: boolean;
}

type OllamaReply = {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{
      id?: string;
      function?: { name?: string; arguments?: string | Record<string, unknown> };
      name?: string;
      arguments?: string | Record<string, unknown>;
    }>;
  };
  done?: boolean;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
};

// Cache model capabilities and last known good model list so slow Ollama calls never wipe the UI.
const capabilityCache = new Map<string, { thinking: boolean; tools: boolean; at: number }>();
let lastGoodModels: ModelInfo[] = [];

function looksLikeThinkingModel(modelName: string): boolean {
  return /(gpt-oss|qwen3|deepseek-r1|qwq|magistral|cogito|r1[:-])/i.test(modelName);
}

/** Check whether a model supports native Ollama `think: true` (cached). */
export async function modelSupportsThinking(modelName: string): Promise<boolean> {
  const cached = capabilityCache.get(modelName);
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.thinking;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const res = await fetch(`${config.host}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName }),
      signal: controller.signal,
    });
    if (!res.ok) return looksLikeThinkingModel(modelName);
    const data = (await res.json()) as { capabilities?: string[] };
    const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
    const result = {
      thinking: caps.includes('thinking') || looksLikeThinkingModel(modelName),
      tools: caps.length === 0 || caps.includes('tools'),
      at: Date.now(),
    };
    capabilityCache.set(modelName, result);
    return result.thinking;
  } catch {
    return looksLikeThinkingModel(modelName);
  } finally {
    clearTimeout(timer);
  }
}

/** Extract inline <think>...</think> blocks from content when a model uses tags instead of message.thinking. */
export function splitThinkTags(raw: string): { thinking: string; content: string } {
  const thoughts: string[] = [];
  const cleaned = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thoughts.push(trimmed);
    return '';
  });
  return {
    thinking: thoughts.join('\n\n'),
    content: cleaned.replace(/^\s*\n/, '').trimStart(),
  };
}

/**
 * Streaming parser that splits inline <think>...</think> chunks from visible content
 * so thinking streams into the thinking panel even for models that emit XML tags.
 */
function createTagSplitter(
  onThinking?: (piece: string) => void,
  onContent?: (piece: string) => void,
) {
  let inThink = false;
  let buffer = '';

  const flushSafe = (final: boolean): void => {
    while (buffer.length > 0) {
      if (inThink) {
        const end = buffer.toLowerCase().indexOf('</think>');
        if (end !== -1) {
          const piece = buffer.slice(0, end);
          if (piece) onThinking?.(piece);
          buffer = buffer.slice(end + '</think>'.length);
          inThink = false;
          continue;
        }
        if (!final) {
          const hold = Math.min(buffer.length, '</think>'.length - 1);
          const safe = buffer.slice(0, buffer.length - hold);
          if (safe) onThinking?.(safe);
          buffer = buffer.slice(buffer.length - hold);
        } else {
          onThinking?.(buffer);
          buffer = '';
        }
        return;
      }

      const start = buffer.toLowerCase().indexOf('<think>');
      if (start !== -1) {
        const piece = buffer.slice(0, start);
        if (piece) onContent?.(piece);
        buffer = buffer.slice(start + '<think>'.length);
        inThink = true;
        continue;
      }
      if (!final) {
        const hold = Math.min(buffer.length, '<think>'.length - 1);
        const safe = buffer.slice(0, buffer.length - hold);
        if (safe) onContent?.(safe);
        buffer = buffer.slice(buffer.length - hold);
      } else {
        onContent?.(buffer);
        buffer = '';
      }
      return;
    }
  };

  return {
    push(piece: string): void {
      buffer += piece;
      flushSafe(false);
    },
    end(): void {
      flushSafe(true);
    },
  };
}

/** Rough token estimate for live prompt-size diagnostics. */
export function estimateTokens(messages: ChatMessage[], tools: unknown[]): number {
  let chars = 0;
  for (const m of messages) chars += (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
  if (tools.length) chars += JSON.stringify(tools).length;
  return Math.max(1, Math.round(chars / 4));
}

export async function listRunningModels(timeoutMs = 3_000): Promise<RunningModel[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.host}/api/ps`, { signal: controller.signal });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      models?: Array<{ name?: string; size?: number; size_vram?: number; expires_at?: string }>;
    };
    return (data.models ?? []).filter((m) => Boolean(m.name)).map((m) => ({
      name: String(m.name),
      sizeBytes: typeof m.size === 'number' ? m.size : undefined,
      sizeVramBytes: typeof m.size_vram === 'number' ? m.size_vram : undefined,
      expiresAt: m.expires_at,
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function chat(
  messages: ChatMessage[],
  tools: unknown[],
  options: {
    model?: string;
    temperature?: number;
    topP?: number;
    repeatPenalty?: number;
    timeoutMs?: number;
    numCtx?: number;
    signal?: AbortSignal;
    /** When true, checks model capability before requesting native message.thinking. */
    think?: boolean;
    onToken?: (piece: string) => void;
    onThinking?: (piece: string) => void;
    /** Live stage callback so the UI can explain model loading, prompt eval, and slow first tokens. */
    onStage?: (stage: string) => void;
  } = {},
): Promise<ChatResult> {
  const timeout = options.timeoutMs ?? config.timeoutMs;
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), timeout);
  const keepAliveTimer = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), timeout);
  };
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;

  const modelName = options.model ?? config.model;
  const numCtx = options.numCtx ?? config.numCtx;
  const shouldStream = Boolean(options.onToken || options.onThinking);
  const parsed: OllamaReply = { message: { content: '', thinking: '', tool_calls: [] } };
  let nativeThinking = '';
  let taggedThinking = '';
  let visibleContent = '';
  const startedAt = Date.now();
  let firstTokenMs = 0;
  let finalMeta: OllamaReply | null = null;

  // Report cold-start loading vs warm prompt evaluation BEFORE waiting silently.
  const estTok = estimateTokens(messages, tools);
  const runningModels = await listRunningModels(1_500);
  const isWarm = runningModels.some((m) => m.name === modelName || m.name.startsWith(`${modelName}:`));
  if (isWarm) {
    options.onStage?.(`Reading prompt (~${estTok} tok, ctx ${numCtx}) with warm ${modelName}`);
  } else {
    options.onStage?.(`Loading ${modelName} into memory (first message is slower)…`);
  }

  // Only pass `think: true` if Ollama reports the model actually supports native thinking.
  const useNativeThink = Boolean(options.think) && (await modelSupportsThinking(modelName));

  // If the first token is slow (common on CPU / RAM swap), update the live debug hint every 5s.
  const waitHint = setInterval(() => {
    if (firstTokenMs > 0 || signal.aborted) {
      clearInterval(waitHint);
      return;
    }
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    if (elapsed >= 12) {
      options.onStage?.(
        `Waiting for first token (${elapsed}s) · ${isWarm ? 'evaluating prompt' : 'loading model'} (~${estTok} tok, ctx ${numCtx}) — CPU inference or RAM swap may be busy`,
      );
    }
  }, 5_000);

  const markFirstToken = (): void => {
    if (firstTokenMs === 0) {
      firstTokenMs = Date.now() - startedAt;
      clearInterval(waitHint);
      options.onStage?.(`First token in ${(firstTokenMs / 1000).toFixed(1)}s · streaming from ${modelName}`);
    }
  };

  const splitter = createTagSplitter(
    (piece) => {
      taggedThinking += piece;
      options.onThinking?.(piece);
    },
    (piece) => {
      visibleContent += piece;
      options.onToken?.(piece);
    },
  );

  const take = (line: string): void => {
    if (!line.trim()) return;
    let part: OllamaReply & { error?: string };
    try {
      part = JSON.parse(line);
    } catch {
      throw new Error(`Ollama returned invalid JSON: ${line.slice(0, 300)}`);
    }
    if (part.error) throw new Error(`Ollama error: ${part.error}`);

    const thinkPiece = part.message?.thinking ?? '';
    if (thinkPiece) {
      markFirstToken();
      nativeThinking += thinkPiece;
      options.onThinking?.(thinkPiece);
    }
    const piece = part.message?.content ?? '';
    if (piece) {
      markFirstToken();
      parsed.message!.content += piece;
      if (shouldStream) splitter.push(piece);
    }
    if (part.message?.tool_calls?.length) {
      markFirstToken();
      parsed.message!.tool_calls!.push(...part.message.tool_calls);
    }
    if (part.done) {
      finalMeta = part;
    }
  };

  try {
    const requestOnce = async (includeThink: boolean): Promise<Response> => {
      const body: Record<string, unknown> = {
        model: modelName,
        messages: messages.map((m) => {
          const clean: Record<string, unknown> = { role: m.role, content: m.content };
          if (m.tool_calls) clean.tool_calls = m.tool_calls;
          if (m.tool_name) clean.tool_name = m.tool_name;
          return clean;
        }),
        tools,
        stream: shouldStream,
        keep_alive: config.keepAlive,
        options: {
          temperature: options.temperature ?? config.temperature,
          top_p: options.topP ?? config.topP,
          repeat_penalty: options.repeatPenalty ?? config.repeatPenalty,
          num_ctx: numCtx,
        },
      };
      if (includeThink) body.think = true;

      return fetch(`${config.host}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    };

    let response: Response;
    try {
      response = await requestOnce(useNativeThink);
      if (response.status === 400 && useNativeThink) {
        const errBody = await response.text();
        if (/think/i.test(errBody)) {
          capabilityCache.set(modelName, { thinking: false, tools: true, at: Date.now() });
          response = await requestOnce(false);
        } else {
          throw new Error(`Ollama returned HTTP 400: ${errBody.slice(0, 600)}`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Ollama returned HTTP')) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Could not reach Ollama at ${config.host} (${detail}). Start it with "ollama serve" and pull a model with "ollama pull ${modelName}".`,
      );
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Ollama returned HTTP ${response.status}: ${body.slice(0, 600)}`);
    }

    if (shouldStream && response.body) {
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        keepAliveTimer();
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        lines.forEach(take);
      }
      take(buffer + decoder.decode());
      splitter.end();
    } else {
      take((await response.text()).replace(/\r?\n/g, ' '));
    }
  } finally {
    clearTimeout(timer);
    clearInterval(waitHint);
  }

  const message = parsed.message ?? {};
  const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((call) => {
    const fn = call.function ?? call;
    let args = fn.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    return {
      id: call.id,
      name: String(fn.name ?? ''),
      arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
    };
  });

  const nsToMs = (ns?: number) => (typeof ns === 'number' ? Math.round(ns / 1e6) : 0);
  const evalMs = nsToMs(finalMeta?.eval_duration);
  const evalTokens = finalMeta?.eval_count ?? 0;
  const metrics: ChatMetrics = {
    model: modelName,
    totalMs: nsToMs(finalMeta?.total_duration) || Date.now() - startedAt,
    loadMs: nsToMs(finalMeta?.load_duration),
    promptEvalMs: nsToMs(finalMeta?.prompt_eval_duration),
    promptTokens: finalMeta?.prompt_eval_count ?? estTok,
    evalMs,
    evalTokens,
    tokensPerSec: evalMs > 0 ? Math.round((evalTokens / (evalMs / 1000)) * 10) / 10 : 0,
    firstTokenMs: firstTokenMs || Date.now() - startedAt,
    numCtx,
  };

  if (!shouldStream) {
    const split = splitThinkTags(typeof message.content === 'string' ? message.content : '');
    const thinking = [nativeThinking.trim(), split.thinking].filter(Boolean).join('\n\n');
    return { content: split.content, thinking, toolCalls, metrics };
  }

  const thinking = [nativeThinking.trim(), taggedThinking.trim()].filter(Boolean).join('\n\n');
  return {
    content: visibleContent.trimStart(),
    thinking,
    toolCalls,
    metrics,
  };
}

export async function listModels(timeoutMs = 10_000): Promise<string[] | null> {
  const info = await listModelsInfo(timeoutMs);
  return info ? info.map((m) => m.name) : null;
}

export async function listModelsInfo(timeoutMs = 10_000): Promise<ModelInfo[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const [tagsRes, running] = await Promise.all([
      fetch(`${config.host}/api/tags`, { signal: controller.signal }),
      listRunningModels(2_000),
    ]);
    if (!tagsRes.ok) return lastGoodModels.length ? lastGoodModels : null;
    const data = (await tagsRes.json()) as {
      models?: Array<{
        name?: string;
        size?: number;
        details?: { parameter_size?: string; quantization_level?: string; family?: string };
      }>;
    };
    const runningMap = new Map(running.map((m) => [m.name, m]));
    const list = (data.models ?? [])
      .filter((m) => Boolean(m.name))
      .map((m) => {
        const name = String(m.name);
        const run = runningMap.get(name);
        return {
          name,
          sizeBytes: typeof m.size === 'number' ? m.size : undefined,
          parameterSize: m.details?.parameter_size,
          quantization: m.details?.quantization_level,
          family: m.details?.family,
          loaded: Boolean(run),
          sizeVramBytes: run?.sizeVramBytes,
        };
      });
    lastGoodModels = list;
    return list;
  } catch {
    return lastGoodModels.length ? lastGoodModels : null;
  } finally {
    clearTimeout(timer);
  }
}

export async function pullModel(
  model: string,
  onProgress: (progress: PullProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const name = model.trim();
  if (!name) throw new Error('Model name is required.');

  let response: Response;
  try {
    response = await fetch(`${config.host}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name, stream: true }),
      signal,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Ollama at ${config.host} (${detail}).`);
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Ollama pull failed (HTTP ${response.status}): ${body.slice(0, 400)}`);
  }

  if (!response.body) {
    onProgress({ status: 'success', done: true, percent: 100 });
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    let part: { status?: string; digest?: string; total?: number; completed?: number; error?: string };
    try {
      part = JSON.parse(line);
    } catch {
      return;
    }
    if (part.error) throw new Error(part.error);
    const total = typeof part.total === 'number' ? part.total : undefined;
    const completed = typeof part.completed === 'number' ? part.completed : undefined;
    const percent = total && completed !== undefined && total > 0
      ? Math.min(100, Math.round((completed / total) * 100))
      : undefined;
    onProgress({
      status: part.status ?? 'downloading',
      digest: part.digest,
      total,
      completed,
      percent,
      done: part.status === 'success',
    });
  };

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    lines.forEach(handleLine);
  }
  handleLine(buffer + decoder.decode());
}
