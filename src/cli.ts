import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import path from 'node:path';
import { config, listSessions, newSession, resumeSession, setWorkdir } from './config.ts';
import { Memory } from './memory.ts';
import { listModels } from './model/ollama.ts';
import { runAgent, type AgentEvent, type Approver } from './agent/agent.ts';
import { runCodeTask } from './workflows/code-task.ts';
import { toolNames } from './tools/index.ts';
import { closeAllTerminals, listTerminalsTool } from './tools/terminals.ts';

const useColor = (): boolean => Boolean(stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string, text: string): string =>
  useColor() ? `\x1b[${code}m${text}\x1b[0m` : text;
const dim = (text: string) => paint('90', text);
const cyan = (text: string) => paint('36', text);
const green = (text: string) => paint('32', text);
const red = (text: string) => paint('31', text);
const bold = (text: string) => paint('1', text);

const HELP = `
Commands:
  /help              Show this help
  /new [name]        Start a fresh conversation in its own workspace
  /sessions          List conversation workspaces
  /resume <id>       Switch to an existing conversation workspace
  /workspace         Show the current workspace and conversation id
  /terminals         List background terminals Lolly opened
  /task <request>    Plan -> build -> check workflow (uses /partner if set)
  /tools             List available tools
  /model <name>      Switch primary Ollama model for this session
  /partner [name]    Set or clear partner model for Plan & Check / alongside
  /along <prompt>    Ask primary and partner models side by side
  /cwd [path]        Show or change the workspace root (leaves conversation mode)
  /history           Show stored conversation size
  /clear             Clear conversation memory
  /yolo              Toggle automatic approval of file edits and commands
  /exit              Quit

Just type a normal request to ask Lolly to work in the current workspace.
`.trim();

function short(value: unknown, max = 240): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

function workspaceLine(): string {
  const session = config.sessionId ? ` (conversation ${config.sessionId})` : '';
  return `${config.workdir}${session}`;
}

async function switchWorkspace(
  change: () => string,
  label: string,
  memory: Memory,
): Promise<void> {
  await memory.save();
  const closed = closeAllTerminals();
  const dir = change();
  await memory.load();
  stdout.write(`${label}: ${dir}\n`);
  if (closed !== 'No terminals to close.') stdout.write(`${closed}\n`);
}

function makeEmitter(showSteps: boolean) {
  let printedThinking = false;
  return (event: AgentEvent): void => {
    switch (event.type) {
      case 'phase':
        printedThinking = false;
        stdout.write(`\n${bold(`[${event.label.toUpperCase()}${event.model ? ` · ${event.model}` : ''}]`)}\n`);
        break;
      case 'status':
        if (showSteps) stdout.write(`${dim(`  ... ${event.text}`)}\n`);
        break;
      case 'step':
        if (showSteps) stdout.write(`${dim(`  step ${event.index}/${event.total}`)}\n`);
        break;
      case 'thinking_delta':
        if (!printedThinking) {
          stdout.write(`${dim('\n  [thinking] ')}`);
          printedThinking = true;
        }
        stdout.write(dim(event.text));
        break;
      case 'thinking':
        if (!printedThinking && event.text) {
          stdout.write(`${dim(`  [thinking] ${short(event.text, 500)}`)}\n`);
        } else if (printedThinking) {
          stdout.write('\n');
        }
        printedThinking = false;
        break;
      case 'plan':
        stdout.write(`${bold('\n  Plan checklist:')}\n`);
        for (const item of event.items) {
          const mark = item.status === 'done' ? '✓' : item.status === 'in_progress' ? '◉' : item.status === 'failed' ? '✗' : '○';
          stdout.write(`    ${mark} ${item.text}\n`);
        }
        break;
      case 'tool_call':
        if (event.reason) stdout.write(`${dim(`  why: ${event.reason}`)}\n`);
        stdout.write(`${cyan(`  > ${event.name}`)} ${dim(short(event.args))}\n`);
        break;
      case 'check':
        stdout.write(`${event.ok ? green(`    [check ${event.checker}: OK]`) : red(`    [check ${event.checker}: ERROR] ${short(event.message, 160)}`)}\n`);
        break;
      case 'tool_result':
        stdout.write(`${dim(`    ${short(event.result)}`)}\n`);
        break;
      case 'text':
        stdout.write(`\n${green('Lolly')} ${event.text}\n`);
        break;
      case 'error':
        stdout.write(`\n${red(`Error: ${event.message}`)}\n`);
        break;
    }
  };
}

function makeApprover(rl?: readline.Interface): Approver {
  return async (name, args, sideEffect) => {
    if (!sideEffect || config.autoApprove) return true;
    if (!rl) return false;

    const answer = await rl.question(
      `${dim(`  Allow ${name}(${short(args, 120)})? [y/N] `)}`,
    );
    return /^y(es)?$/i.test(answer.trim());
  };
}

async function checkModel(model: string): Promise<void> {
  const models = await listModels();
  if (models === null) {
    process.stderr.write(
      `${red('Warning')}: Ollama is not reachable at ${config.host}.\n` +
        `  Start it with: ollama serve\n` +
        `  Then pull a model: ollama pull ${model}\n\n`,
    );
    return;
  }
  if (models.length > 0 && !models.some((name) => name === model || name.startsWith(`${model}:`))) {
    process.stderr.write(
      `${red('Warning')}: model "${model}" is not installed locally.\n` +
        `  Available: ${models.join(', ') || '(none)'}\n` +
        `  Pull it with: ollama pull ${model}\n\n`,
    );
  }
}

function printBanner(model: string, memory: Memory): void {
  stdout.write(
    `\n${bold('Lolly')} ${dim('local coding agent')}\n` +
      `${dim('model    ')} ${model}\n` +
      `${dim('host     ')} ${config.host}\n` +
      `${dim('workspace')} ${workspaceLine()}\n` +
      `${dim('memory   ')} ${memory.size} message(s) loaded\n\n` +
      `Type ${cyan('/help')} for commands. Use ${cyan('/exit')} to quit.\n`,
  );
}

async function runOneShot(prompt: string, model: string, memory: Memory): Promise<void> {
  const emit = makeEmitter(false);
  const approve = makeApprover();
  if (prompt.trim().startsWith('/task ')) {
    await runCodeTask(prompt.trim().slice(6), memory, emit, approve, model);
  } else {
    await runAgent(prompt, memory, emit, approve, model);
  }
}

export async function main(argv: string[]): Promise<void> {
  let model = config.model;
  let partnerModel = config.partnerModel;
  let oneShot: string | null = null;
  let explicitYes = false;
  let cwdFlag = false;
  let newFlag = false;
  let sessionFlag: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      stdout.write(
        `Lolly - local coding agent\n\nUsage: lolly [options] [request]\n\nOptions:\n` +
          `  --model <name>      Use a different Ollama model\n` +
          `  --new               Create a fresh conversation workspace\n` +
          `  --session <id>      Resume/create a named conversation workspace\n` +
          `  --workspaces <dir>  Root folder for conversation workspaces\n` +
          `  --cwd <path>        Work directly in an existing folder\n` +
          `  --yes               Auto-approve tools (one-shot mode already does this)\n` +
          `  --no-color          Disable ANSI colors\n` +
          `  -h, --help          Show help\n\n${HELP}\n`,
      );
      return;
    }
    if (arg === '--model' || arg === '--cwd' || arg === '--session' || arg === '--workspaces') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      if (arg === '--model') model = value;
      else if (arg === '--session') sessionFlag = path.basename(value);
      else if (arg === '--workspaces') config.workspacesRoot = path.resolve(value);
      else {
        setWorkdir(path.resolve(value));
        config.workdirExplicit = true;
        config.sessionId = null;
        cwdFlag = true;
      }
      continue;
    }
    if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length);
      continue;
    }
    if (arg.startsWith('--cwd=')) {
      setWorkdir(path.resolve(arg.slice('--cwd='.length)));
      config.workdirExplicit = true;
      config.sessionId = null;
      cwdFlag = true;
      continue;
    }
    if (arg.startsWith('--session=')) {
      sessionFlag = path.basename(arg.slice('--session='.length));
      continue;
    }
    if (arg.startsWith('--workspaces=')) {
      config.workspacesRoot = path.resolve(arg.slice('--workspaces='.length));
      continue;
    }
    if (arg === '--new') {
      newFlag = true;
      continue;
    }
    if (arg === '--yes' || arg === '-y') {
      explicitYes = true;
      config.autoApprove = true;
      continue;
    }
    if (arg === '--no-color') {
      // Handled via NO_COLOR below; accept the flag for convenience.
      process.env.NO_COLOR = '1';
      continue;
    }
    if (!arg.startsWith('-')) {
      oneShot = argv.slice(i).join(' ');
      break;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (newFlag && sessionFlag) throw new Error('Use either --new or --session, not both');
  if ((newFlag || sessionFlag) && (cwdFlag || config.workdirExplicit)) {
    throw new Error('--new/--session cannot be combined with --cwd or LOLLY_WORKDIR');
  }

  // Interactive sessions are isolated by default. One-shot runs keep the explicit folder.
  if (sessionFlag) resumeSession(sessionFlag);
  else if (newFlag) newSession();
  else if (!oneShot && !cwdFlag && !config.workdirExplicit) newSession();

  // A one-shot request is an explicit instruction to act, so allow tools.
  if (oneShot && !explicitYes) config.autoApprove = true;

  const memory = new Memory();
  await memory.load();
  await checkModel(model);

  if (oneShot) {
    try {
      await runOneShot(oneShot, model, memory);
    } finally {
      closeAllTerminals();
    }
    return;
  }

  const rl = readline.createInterface({ input: stdin, output: stdout });
  const emit = makeEmitter(config.logToolCalls);
  const approve = makeApprover(rl);
  printBanner(model, memory);

  try {
    while (true) {
      let line: string;
      try {
        line = (await rl.question(`${green('lolly')} ${dim('>')} `)).trim();
      } catch {
        break;
      }
      if (!line) continue;

      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        stdout.write(`${HELP}\n`);
        continue;
      }
      if (line === '/tools') {
        stdout.write(`${toolNames.join(', ')}\n`);
        continue;
      }
      if (line === '/terminals') {
        stdout.write(`${listTerminalsTool.execute({})}\n`);
        continue;
      }
      if (line === '/sessions') {
        const ids = listSessions();
        if (ids.length === 0) {
          stdout.write(`No conversation workspaces yet under ${config.workspacesRoot}.\n`);
        } else {
          stdout.write(
            `Conversation workspaces under ${config.workspacesRoot}:\n` +
              ids.map((id) => `${id === config.sessionId ? '* ' : '  '}${id}`).join('\n') +
              '\n',
          );
        }
        continue;
      }
      if (line === '/workspace') {
        stdout.write(`${workspaceLine()}\nHistory: ${config.historyFile}\n`);
        continue;
      }
      if (line === '/history') {
        stdout.write(`${memory.size} message(s) stored at ${config.historyFile}\n`);
        continue;
      }
      if (line === '/new' || line.startsWith('/new ')) {
        const requested = line.slice('/new'.length).trim();
        if (requested && listSessions().includes(requested)) {
          stdout.write(`Session "${requested}" already exists. Use /resume ${requested}.\n`);
          continue;
        }
        await switchWorkspace(
          () => newSession(requested || undefined),
          'New conversation workspace',
          memory,
        );
        continue;
      }
      if (line.startsWith('/resume')) {
        const id = line.slice('/resume'.length).trim();
        if (!id) {
          stdout.write('Usage: /resume <id> (see /sessions)\n');
          continue;
        }
        if (!listSessions().includes(id)) {
          stdout.write(`Unknown session "${id}". Use /sessions to list them.\n`);
          continue;
        }
        await switchWorkspace(() => resumeSession(id), `Resumed conversation ${id}`, memory);
        continue;
      }
      if (line === '/clear') {
        await memory.clear();
        stdout.write('Conversation cleared.\n');
        continue;
      }
      if (line === '/yolo') {
        config.autoApprove = !config.autoApprove;
        stdout.write(`Automatic approval: ${config.autoApprove ? 'on' : 'off'}\n`);
        continue;
      }
      if (line.startsWith('/model')) {
        const next = line.slice('/model'.length).trim();
        if (!next) stdout.write(`Current model: ${model}\n`);
        else {
          model = next;
          stdout.write(`Model set to ${model}\n`);
          await checkModel(model);
        }
        continue;
      }
      if (line.startsWith('/partner')) {
        const next = line.slice('/partner'.length).trim();
        if (!next) {
          stdout.write(`Partner model: ${partnerModel || '(same as main model)'}\n`);
        } else if (next === 'off' || next === 'none' || next === 'same') {
          partnerModel = '';
          stdout.write('Partner model cleared (using main model).\n');
        } else {
          partnerModel = next;
          stdout.write(`Partner model set to ${partnerModel}\n`);
          await checkModel(partnerModel);
        }
        continue;
      }
      if (line.startsWith('/along ')) {
        const prompt = line.slice('/along '.length).trim();
        const second = partnerModel || model;
        const { askModel } = await import('./agent/agent.ts');
        stdout.write(`\n${bold(`[${model}]`)}\n`);
        const a = await askModel(prompt, model);
        if (a.thinking) stdout.write(`${dim(`[thinking] ${short(a.thinking, 400)}`)}\n`);
        stdout.write(`${a.content}\n\n${bold(`[${second}]`)}\n`);
        const b = await askModel(prompt, second);
        if (b.thinking) stdout.write(`${dim(`[thinking] ${short(b.thinking, 400)}`)}\n`);
        stdout.write(`${b.content}\n`);
        continue;
      }
      if (line.startsWith('/cwd')) {
        const next = line.slice('/cwd'.length).trim();
        if (!next) stdout.write(`Workspace: ${workspaceLine()}\n`);
        else {
          await switchWorkspace(
            () => {
              const dir = path.resolve(next);
              setWorkdir(dir);
              config.workdirExplicit = true;
              config.sessionId = null;
              return dir;
            },
            'Workspace set to',
            memory,
          );
        }
        continue;
      }
      if (line.startsWith('/task')) {
        const request = line.slice('/task'.length).trim();
        if (!request) {
          stdout.write('Usage: /task <request>\n');
          continue;
        }
        await runCodeTask(request, memory, emit, approve, model, {
          partnerModel: partnerModel || undefined,
          stream: true,
        });
        continue;
      }
      if (line.startsWith('/')) {
        stdout.write(`Unknown command "${line}". Type /help.\n`);
        continue;
      }

      await runAgent(line, memory, emit, approve, model);
    }
  } finally {
    rl.close();
    closeAllTerminals();
    await memory.save();
  }
}
