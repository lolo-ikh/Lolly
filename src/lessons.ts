import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.ts';

export type LessonCategory = 'bug' | 'preference' | 'architecture' | 'tooling' | 'general';

export interface Lesson {
  text: string;
  category: LessonCategory;
  createdAt: string;
  source?: string;
}

const MAX_LESSONS = 60;
const MAX_IN_PROMPT = 12;

function lessonFile(): string {
  const workspace = config.sessionId
    ? path.join(config.workspacesRoot, config.sessionId)
    : config.workdir;
  return path.join(workspace, '.lolly/memory.json');
}

function normalizeCategory(raw: unknown): LessonCategory {
  const value = String(raw ?? '').toLowerCase().trim();
  if (['bug', 'preference', 'architecture', 'tooling', 'general'].includes(value)) {
    return value as LessonCategory;
  }
  return 'general';
}

/** Persistent per-workspace lessons that survive chat resumes and restarts. */
export class LessonStore {
  private lessons: Lesson[] = [];
  private file: string;

  constructor(file = lessonFile()) {
    this.file = file;
  }

  async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'));
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { lessons?: unknown }).lessons)
          ? (parsed as { lessons: unknown[] }).lessons
          : [];
      this.lessons = arr
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({
          text: String(item.text ?? '').trim(),
          category: normalizeCategory(item.category),
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
          source: typeof item.source === 'string' ? item.source : undefined,
        }))
        .filter((item) => Boolean(item.text))
        .slice(-MAX_LESSONS);
    } catch {
      this.lessons = [];
    }
  }

  async save(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(
        this.file,
        JSON.stringify({ lessons: this.lessons }, null, 2) + '\n',
        'utf8',
      );
    } catch {
      // Memory is best-effort.
    }
  }

  list(): Lesson[] {
    return [...this.lessons];
  }

  async add(text: string, category?: unknown, source?: string): Promise<{ added: boolean; total: number }> {
    const clean = String(text ?? '').trim().slice(0, 800);
    if (!clean) return { added: false, total: this.lessons.length };
    await this.load();
    const key = clean.toLowerCase().replace(/\s+/g, ' ');
    if (this.lessons.some((lesson) => lesson.text.toLowerCase().replace(/\s+/g, ' ') === key)) {
      return { added: false, total: this.lessons.length };
    }
    this.lessons.push({
      text: clean,
      category: normalizeCategory(category),
      createdAt: new Date().toISOString(),
      source: source ? String(source).slice(0, 80) : undefined,
    });
    this.lessons = this.lessons.slice(-MAX_LESSONS);
    await this.save();
    return { added: true, total: this.lessons.length };
  }

  /** Compact block injected into the system prompt so the agent applies past lessons. */
  context(): string {
    if (!this.lessons.length) return '';
    const lines = this.lessons.slice(-MAX_IN_PROMPT).map((l, i) => `${i + 1}. [${l.category}] ${l.text}`);
    return `WORKSPACE LESSONS (learned from earlier work; follow when relevant)\n${lines.join('\n')}`;
  }
}
