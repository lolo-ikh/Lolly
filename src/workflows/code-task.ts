import { config } from '../config.ts';
import { askModel, runAgent, type Approver, type Emit } from '../agent/agent.ts';
import type { Memory } from '../memory.ts';
import { parsePlanText, setPlan, type PlanItem } from '../tools/plan.ts';

/**
 * Structured autonomous workflow for larger tasks:
 *   1. plan   (plannerModel, no tools) -> live checklist
 *   2. build  (primaryModel, tools + auto-check + update_plan)
 *   3. check  (plannerModel or primaryModel, tools + retry limit)
 *
 * Works in both the CLI (`/task <request>`) and the Web UI (`/task` or Plan & Build mode).
 */
export async function runCodeTask(
  request: string,
  memory: Memory,
  emit: Emit,
  approve: Approver,
  model?: string,
  options: {
    partnerModel?: string;
    signal?: AbortSignal;
    stream?: boolean;
  } = {},
): Promise<string> {
  const buildModel = model ?? config.model;
  const planCheckModel = options.partnerModel?.trim() || buildModel;
  const { signal, stream } = options;

  // Phase 1: Plan
  emit({ type: 'phase', label: 'plan', model: planCheckModel });
  emit({ type: 'status', text: `Making a step-by-step plan with ${planCheckModel}…` });

  const planReply = await askModel(
    `Make a short, numbered checklist (3 to 6 concrete steps) for this coding task. Each step should be one small verifiable action. Do not write code, just the numbered list.\n\nTask: ${request}`,
    planCheckModel,
    {
      signal,
      stream,
      onThinking: (text) => emit({ type: 'thinking_delta', text, model: planCheckModel }),
      onToken: (text) => emit({ type: 'delta', text, model: planCheckModel }),
    },
  );
  if (planReply.thinking) emit({ type: 'thinking', text: planReply.thinking, model: planCheckModel });
  const planText = planReply.content.trim();
  const items: PlanItem[] = parsePlanText(planText);
  if (items.length > 0) {
    items[0].status = 'in_progress';
    setPlan(items);
    emit({ type: 'plan', items });
  }
  emit({ type: 'text', text: `Plan:\n${planText}`, model: planCheckModel });

  if (signal?.aborted) return 'Stopped after planning.';

  // Phase 2: Build
  emit({ type: 'phase', label: 'build', model: buildModel });
  emit({ type: 'status', text: `Building with ${buildModel}…` });

  const checklistBlock = items.length > 0
    ? items.map((item, i) => `${i + 1}. [${item.status}] ${item.text}`).join('\n')
    : planText;

  await runAgent(
    `Implement the following task step by step.\n\nPlan checklist:\n${checklistBlock}\n\nInstructions:\n- Start by calling update_plan to track these steps.\n- For long files (>80 lines), write a working skeleton first, then add one section at a time with edit_file.\n- Mark each step "done" with update_plan as you finish it and keep going until every step is done.\n- Fix any [check ...: ERROR] immediately before moving on.\n\nTask: ${request}`,
    memory,
    emit,
    approve,
    buildModel,
    { signal, stream, keepPlan: true },
  );

  if (signal?.aborted) return 'Stopped after build phase.';

  // Phase 3: Check & Verify
  emit({ type: 'phase', label: 'check', model: planCheckModel });
  emit({ type: 'status', text: `Verifying changes with ${planCheckModel}…` });

  const finalAnswer = await runAgent(
    `Verify the work done for this task: "${request}".\n1. Inspect the changed files with read_file if you have not already.\n2. Run the most relevant test/build/run command with run_command.\n3. If there is an error, fix the root cause and re-run (at most ${config.maxRetries} retries).\n4. Update the plan checklist to mark completed steps "done" (or "failed" if blocked), and give a brief summary of what changed and how to verify it.`,
    memory,
    emit,
    approve,
    planCheckModel,
    { signal, stream, keepPlan: true, maxSteps: Math.max(8, Math.floor(config.maxSteps / 2)) },
  );

  return finalAnswer;
}
