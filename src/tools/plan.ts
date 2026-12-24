import { defineTool } from './schema.ts';

export type PlanStatus = 'pending' | 'in_progress' | 'done' | 'failed';

export interface PlanItem {
  text: string;
  status: PlanStatus;
}

export type PlanListener = (items: PlanItem[]) => void;

let currentListener: PlanListener | null = null;
let currentPlan: PlanItem[] = [];

export function setPlanListener(listener: PlanListener | null): void {
  currentListener = listener;
}

export function getPlan(): PlanItem[] {
  return currentPlan;
}

export function setPlan(items: PlanItem[]): void {
  currentPlan = items.map((item) => ({ text: item.text, status: item.status }));
  currentListener?.(currentPlan);
}

export function clearPlan(): void {
  currentPlan = [];
}

function normalizeStatus(raw: unknown): PlanStatus {
  const s = String(raw ?? '').toLowerCase().trim();
  if (s === 'done' || s === 'complete' || s === 'completed') return 'done';
  if (s === 'in_progress' || s === 'working' || s === 'active') return 'in_progress';
  if (s === 'failed' || s === 'error' || s === 'blocked') return 'failed';
  return 'pending';
}

export function parsePlanItems(input: unknown): PlanItem[] {
  if (!Array.isArray(input)) return [];
  const items: PlanItem[] = [];
  for (const raw of input) {
    if (typeof raw === 'string' && raw.trim()) {
      items.push({ text: raw.trim(), status: 'pending' });
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const text = String(obj.text ?? obj.title ?? obj.step ?? '').trim();
      if (text) items.push({ text, status: normalizeStatus(obj.status) });
    }
  }
  return items.slice(0, 12);
}

/** Parse a numbered markdown list (from the planning phase) into checklist items. */
export function parsePlanText(text: string): PlanItem[] {
  const lines = text.split(/\r?\n/);
  const items: PlanItem[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const match = /^(?:\d+[.)]|[-*])\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(line);
    if (match && match[1]) {
      const cleaned = match[1].replace(/\*\*/g, '').trim();
      if (cleaned) items.push({ text: cleaned, status: 'pending' });
    }
  }
  return items.slice(0, 8);
}

export const updatePlanTool = defineTool<{ items: Array<{ text: string; status?: string }> }>({
  name: 'update_plan',
  description:
    'Updates the live checklist shown to the user so they can follow your progress. Use this for multi-step tasks: call it first with all steps (first one in_progress), then update each step to done as you finish it.',
  parameters: {
    items: {
      type: 'array',
      description: 'Ordered checklist items. Each item should be an object { "text": "...", "status": "pending" | "in_progress" | "done" | "failed" }.',
      items: {
        type: 'object',
        description: 'Checklist step with text and status.',
      },
      required: true,
    },
  },
  execute(args) {
    const items = parsePlanItems(args.items);
    if (items.length === 0) return 'No valid checklist items provided.';
    setPlan(items);
    const done = items.filter((item) => item.status === 'done').length;
    return `Plan updated (${done}/${items.length} done):\n${items.map((item) => `[${item.status}] ${item.text}`).join('\n')}`;
  },
});
