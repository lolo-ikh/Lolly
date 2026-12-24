import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';
import type { ChatMessage } from './model/ollama.ts';

const MAX_MESSAGES = 80;

/** Conversation history persisted to a local JSON file. */
export class Memory {
  messages: ChatMessage[] = [];

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(config.historyFile, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.messages = parsed.slice(-MAX_MESSAGES) as ChatMessage[];
      }
    } catch {
      this.messages = [];
    }
  }

  async save(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(config.historyFile), { recursive: true });
      await fs.writeFile(
        config.historyFile,
        JSON.stringify(this.messages.slice(-MAX_MESSAGES), null, 2),
        'utf8',
      );
    } catch {
      // Memory is best-effort; a failed write must not break the agent.
    }
  }

  async clear(): Promise<void> {
    this.messages = [];
    await this.save();
  }

  push(message: ChatMessage): void {
    this.messages.push(message);
  }

  pop(): void {
    this.messages.pop();
  }

  get size(): number {
    return this.messages.length;
  }
}
