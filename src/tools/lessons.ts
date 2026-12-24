import { LessonStore } from '../lessons.ts';
import { defineTool } from './schema.ts';

export const recordLessonTool = defineTool<{
  text: string;
  category: string;
  source?: string;
}>({
  name: 'record_lesson',
  description:
    'Persist a short, reusable lesson about this workspace (a bug fix, a user preference, a build quirk, or an architectural decision) so future chats remember it.',
  parameters: {
    text: {
      type: 'string',
      description: 'One concise, durable lesson (max 800 chars), e.g. "Tests require Node 24 type stripping; do not add ts-node".',
      required: true,
    },
    category: {
      type: 'string',
      description: 'One of: bug, preference, architecture, tooling, general.',
      required: false,
      default: 'general',
    },
    source: {
      type: 'string',
      description: 'Optional filename or command this lesson came from.',
      required: false,
    },
  },
  async execute(args) {
    const store = new LessonStore();
    const result = await store.add(args.text, args.category, args.source);
    return result.added
      ? `Recorded lesson (${args.category || 'general'}). ${result.total} lesson(s) saved in this workspace.`
      : `Lesson already recorded. ${result.total} lesson(s) saved in this workspace.`;
  },
});
