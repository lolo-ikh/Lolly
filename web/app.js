const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const log = $('#log');
const input = $('#input');

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_PATHS = {
  folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  drive: ['M22 12H2', 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'],
  up: ['M12 19V5', 'm5 12 7-7 7 7'],
  think: ['M12 3a6 6 0 0 0-3.5 10.9c.5.4.8 1 .9 1.6h5.2c.1-.6.4-1.2.9-1.6A6 6 0 0 0 12 3Z', 'M9 19h6', 'M10 22h4'],
  plan: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
  check: ['M20 6 9 17l-5-5'],
  x: ['M18 6 6 18', 'M6 6l12 12'],
  circle: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z'],
  dot: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z', 'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  layers: ['m12 2 10 5-10 5L2 7Z', 'm2 17 10 5 10-5', 'm2 12 10 5 10-5'],
  cpu: ['M4 4h16v16H4z', 'M9 9h6v6H9z', 'M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3'],
  code: ['m16 18 6-6-6-6', 'm8 6-6 6 6 6'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z', 'm21 21-4.3-4.3'],
};

function icon(name, cls = 'ic-sm') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  for (const d of ICON_PATHS[name] || ICON_PATHS.circle) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

const state = {
  status: null,
  running: false,
  mode: 'chat',
  sideTab: 'files',
  selected: null,
  selectedChange: null,
  changes: [],
  changesTotals: { files: 0, added: 0, removed: 0 },
  seen: new Set(),
  pending: [],
  approvals: new Map(),
  live: null,
  liveThink: null,
  planCard: null,
  compares: new Map(),
  runStartedAt: 0,
  timer: null,
  lastStep: '',
  lastToolBlock: null,
  terminalOutputs: new Map(),
  viewingTerminal: null,
};

function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/* ---------- transcript ---------- */

function add(node) {
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
  log.querySelector('.welcome')?.remove();
  log.append(node);
  if (nearBottom) log.scrollTop = log.scrollHeight;
  return node;
}

function format(node, source) {
  node.replaceChildren();
  source.split(/```/).forEach((part, i) => {
    if (i % 2) {
      const code = part.replace(/^[\w+-]*\n/, '');
      const block = el('div', 'block');
      const copy = el('button', '', 'Copy');
      copy.onclick = async () => {
        await navigator.clipboard.writeText(code);
        copy.textContent = 'Copied';
      };
      block.append(el('pre', '', code), copy);
      node.append(block);
      return;
    }
    for (const piece of part.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (piece.startsWith('`') && piece.endsWith('`')) node.append(el('code', '', piece.slice(1, -1)));
      else if (piece.startsWith('**') && piece.endsWith('**')) node.append(el('strong', '', piece.slice(2, -2)));
      else if (piece) node.append(piece);
    }
  });
}

const NAMES = {
  list_files: 'List', read_file: 'Read', write_file: 'Write', edit_file: 'Edit',
  delete_file: 'Delete', create_directory: 'Folder', search_files: 'Search',
  run_command: 'Run', update_plan: 'Plan', open_terminal: 'Terminal',
  read_terminal: 'Check terminal', list_terminals: 'Terminals', close_terminal: 'Close terminal',
  record_lesson: 'Lesson', web_search: 'Web search', web_fetch: 'Web fetch', delegate_task: 'Delegate',
};

function parseArgs(args) {
  if (typeof args !== 'string') return args || {};
  try { return JSON.parse(args); } catch { return {}; }
}

function diffPreview(removed, added) {
  const box = el('div', 'diff');
  const lines = (value, cls, sign) => {
    if (!value) return;
    for (const line of String(value).split('\n').slice(0, 300)) box.append(el('div', cls, `${sign} ${line}`));
  };
  lines(removed, 'del', '-');
  lines(added, 'add', '+');
  return box;
}

function preview(name, args) {
  if (name === 'edit_file') return diffPreview(args.old_text, args.new_text);
  if (name === 'write_file') return diffPreview('', args.content);
  if (args.command) return el('pre', '', `$ ${args.command}`);
  return null;
}

function renderThought(text, model, live = false) {
  const details = el('details', live ? 'thought live' : 'thought');
  details.open = $('#show-think').checked;
  const summary = el('summary');
  summary.append(icon('think', 'ic-sm'), el('span', '', 'Thinking'));
  if (model) summary.append(el('small', '', model));
  const pre = el('pre', '', text);
  details.append(summary, pre);
  add(details);
  return { details, pre, text };
}

function finishThought() {
  if (!state.liveThink) return;
  state.liveThink.details.classList.remove('live');
  state.liveThink = null;
}

function toolBlock(name, rawArgs, reason, model) {
  const args = parseArgs(rawArgs);
  const block = el('details', 'tool');
  const summary = el('summary');
  const target = args.path || args.command || args.query || args.terminal_id || '';
  summary.append(el('b', '', NAMES[name] || name));
  if (target) summary.append(el('span', 'target', target));
  if (model && state.status?.partnerModel) {
    summary.append(el('span', 'note', `(${model})`));
  }
  block.append(summary);

  const why = reason || args.reason || args.description;
  if (why) {
    const reasonBox = el('div', 'tool-reason');
    reasonBox.append(el('b', '', 'Why'), why);
    block.append(reasonBox);
  }

  const change = preview(name, args);
  if (change) {
    block.append(change);
    block.open = name === 'edit_file' || name === 'write_file' || name === 'run_command' || name === 'open_terminal';
  }
  if ((name === 'write_file' || name === 'edit_file' || name === 'read_file') && args.path) {
    const openBtn = el('button', 'mini open-file-btn', `Open ${args.path}`);
    openBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFile(args.path);
    };
    summary.append(openBtn);
  }
  state.pending.push(block);
  state.lastToolBlock = block;
  return add(block);
}

function toolResult(result, okHint) {
  const block = state.pending.shift();
  if (!block) return;
  const failed = okHint === false ||
    /^(Error|Permission denied|Stopped|exit (?!0\b))/.test(result) ||
    (result.includes('[check ') && result.includes(': ERROR'));
  block.classList.add(failed ? 'fail' : 'ok');

  const exitMatch = /^exit\s+(-?\d+)/.exec(result);
  if (exitMatch) {
    const code = exitMatch[1];
    block.querySelector('summary')?.append(el('span', `badge ${code === '0' ? 'ok' : 'fail'}`, `exit ${code}`));
  }
  block.append(el('pre', '', result));
  if (failed) block.open = true;
}

function attachCheckBadge(event) {
  const block = state.lastToolBlock;
  if (!block) return;
  const summary = block.querySelector('summary');
  if (!summary) return;
  summary.append(el('span', `badge ${event.ok ? 'ok' : 'fail'}`, `${event.ok ? 'OK' : 'ERR'} ${event.checker}`));
  if (!event.ok) block.open = true;
}

function renderMetrics(m) {
  if (!m) return;
  const parts = [];
  if (m.loadMs > 200) parts.push(`load ${(m.loadMs / 1000).toFixed(1)}s`);
  if (m.promptEvalMs > 0) parts.push(`prompt ${(m.promptEvalMs / 1000).toFixed(1)}s (${m.promptTokens} tok)`);
  if (m.evalMs > 0) parts.push(`reply ${(m.evalMs / 1000).toFixed(1)}s (${m.evalTokens} tok, ${m.tokensPerSec} tok/s)`);
  parts.push(`ctx ${m.numCtx}`);
  const line = el('div', 'metrics-line', `${m.model} · ${parts.join(' · ')}`);
  if (m.tokensPerSec > 0 && m.tokensPerSec < 3) {
    line.append(el('span', 'speed-warn', ' · slow on CPU — try qwen2.5-coder:3b (~3x faster) or close heavy apps'));
  }
  add(line);
}

function renderPlan(items) {
  if (!items || !items.length) return;
  if (!state.planCard || !state.planCard.isConnected) {
    state.planCard = el('div', 'plan-card');
    add(state.planCard);
  }
  const done = items.filter((item) => item.status === 'done').length;
  const head = el('div', 'plan-head');
  const left = el('span', 'icon-btn');
  left.append(icon('plan', 'ic-sm'), el('span', '', 'Plan checklist'));
  head.append(left, el('span', '', `${done}/${items.length} done`));
  const ul = el('ul', 'plan-list');
  const iconMap = { pending: 'circle', in_progress: 'dot', done: 'check', failed: 'x' };
  for (const item of items) {
    const li = el('li', item.status);
    const icoWrap = el('span', 'ico');
    icoWrap.append(icon(iconMap[item.status] || 'circle', 'ic-xs'));
    li.append(icoWrap, el('span', '', item.text));
    ul.append(li);
  }
  state.planCard.replaceChildren(head, ul);
}

function welcome() {
  const box = el('div', 'welcome');
  box.append(
    el('span', 'pop'),
    el('h1', '', 'What are we making?'),
    el('p', '', 'Lolly thinks out loud, edits code, auto-checks for errors, and tracks every diff in your workspace.'),
  );
  const actions = el('div', 'welcome-actions');
  const chooseFolder = el('button', 'primary icon-btn');
  chooseFolder.append(icon('folder', 'ic-sm'), el('span', '', 'Choose workspace folder'));
  chooseFolder.onclick = openPicker;
  const manageModels = el('button', 'icon-btn');
  manageModels.append(icon('cpu', 'ic-sm'), el('span', '', 'Models & Speed'));
  manageModels.onclick = openModels;
  actions.append(chooseFolder, manageModels);
  box.append(actions);

  const ideas = el('div', 'ideas');
  for (const [icName, title, idea, mode] of [
    ['code', 'Plan & build an app', 'Build a small todo app in index.html and check it works', 'task'],
    ['layers', 'Compare two models', 'Explain the best way to structure a REST API in Node.js', 'along'],
    ['search', 'Inspect this folder', 'List the files in this workspace and explain what each does', 'chat'],
  ]) {
    const button = el('button');
    const icBox = el('span', 'idea-icon');
    icBox.append(icon(icName, 'ic-sm'));
    button.append(icBox, el('strong', '', title), el('small', '', idea));
    button.onclick = () => {
      setMode(mode);
      input.value = idea;
      grow();
      input.focus();
    };
    ideas.append(button);
  }
  box.append(ideas);
  return box;
}

async function loadHistory() {
  const { messages } = await api('/api/history');
  log.replaceChildren();
  state.pending = [];
  state.approvals.clear();
  state.live = null;
  state.liveThink = null;
  state.planCard = null;
  state.lastToolBlock = null;
  for (const message of messages) {
    if (message.role === 'user') add(el('div', 'user', message.content));
    if (message.role === 'assistant') {
      if (message.thinking) {
        const t = renderThought(message.thinking, message.model, false);
        t.details.open = false;
      }
      if (message.content) {
        const bubble = add(el('div', 'answer'));
        if (message.model) bubble.dataset.author = message.model;
        format(bubble, message.content);
      }
      for (const call of message.tool_calls || []) {
        toolBlock(call.function.name, call.function.arguments, undefined, message.model);
      }
    }
    if (message.role === 'tool') toolResult(message.content);
  }
  if (!log.children.length) log.append(welcome());
  log.scrollTop = log.scrollHeight;
}

/* ---------- live status & events ---------- */

function updateElapsed() {
  if (!state.running || !state.runStartedAt) return;
  const secs = Math.floor((Date.now() - state.runStartedAt) / 1000);
  $('#status-time').textContent = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`;
}

function setRunning(running) {
  state.running = running;
  app.classList.toggle('busy', running);
  $('#stop').hidden = !running;
  $('#send').hidden = running;
  $('#new-session').disabled = running;
  $('#live-status').hidden = !running;

  if (running) {
    if (!state.runStartedAt) state.runStartedAt = Date.now();
    if (!state.timer) state.timer = setInterval(updateElapsed, 1000);
    updateElapsed();
  } else {
    clearInterval(state.timer);
    state.timer = null;
    state.runStartedAt = 0;
    state.lastStep = '';
    $('#status-phase').hidden = true;
    $('#status-step').textContent = '';
    $('#status-time').textContent = '';
    $('#status-text').textContent = '';
    finishThought();
  }
}

function dropLive() {
  state.live?.node.remove();
  state.live = null;
}

function renderDecision(event) {
  const card = el('div', `decision stage-${event.stage || 'decide'}`);
  const head = el('div', 'decision-head');
  head.append(el('span', 'stage-chip', event.stage || 'decide'));
  if (typeof event.confidence === 'number') {
    head.append(el('span', 'note', `confidence ${Math.round(event.confidence * 100)}%`));
  }
  if (event.risk && event.risk !== 'low') {
    head.append(el('span', `risk-chip risk-${event.risk}`, `${event.risk} risk`));
  }
  card.append(head, el('div', 'decision-text', event.text || ''));
  add(card);
}

function renderSubagent(event) {
  if (event.type === 'subagent:start') {
    const card = el('div', 'subagent');
    card.dataset.role = event.role;
    const head = el('div', 'subagent-head');
    head.append(
      el('span', 'stage-chip', `sub-agent · ${event.role}`),
      el('span', 'note', `${event.model} · up to ${event.maxSteps} steps`),
    );
    const status = el('div', 'subagent-status', event.goal);
    card.append(head, status);
    state.subagentCard = card;
    add(card);
    return;
  }
  const card = state.subagentCard;
  if (event.type === 'subagent:step' && card) {
    card.querySelector('.subagent-status').textContent = `[${event.step}/${event.total}] ${event.text}`;
    return;
  }
  if (event.type === 'subagent:done') {
    const done = el('div', `subagent-done ${event.ok ? 'ok' : 'failed'}`);
    done.append(
      el('div', 'decision-head',
        el('span', 'stage-chip', `${event.role} done`),
        el('span', 'note', `${event.steps} step(s) · ${event.ok ? 'ok' : 'failed'}`)),
      el('pre', '', event.result || ''),
    );
    add(done);
    if (card) {
      card.querySelector('.subagent-status').textContent = `Completed in ${event.steps} step(s)`;
      state.subagentCard = null;
    }
  }
}

function approvalCard(event) {
  const args = parseArgs(event.args);
  const card = el('div', `approval${event.risk === 'high' ? ' high-risk' : ''}`);
  const title = el('p', '', `Lolly wants to ${(NAMES[event.name] || event.name).toLowerCase()} ${args.path || args.command || args.terminal_id || ''}`);
  if (event.risk && event.risk !== 'low') {
    title.append(el('span', `risk-chip risk-${event.risk}`, `${event.risk} risk`));
  }
  card.append(title);
  const why = event.reason || args.reason || args.description;
  if (why) card.append(el('div', 'why', `Why: ${why}`));
  const change = preview(event.name, args);
  if (change) card.append(change);
  const actions = el('div', 'actions');
  const allow = el('button', 'primary', 'Allow (Y)');
  const deny = el('button', '', 'Deny (N)');
  allow.onclick = () => answer(event.id, true);
  deny.onclick = () => answer(event.id, false);
  actions.append(allow, deny);
  card.append(actions);
  state.approvals.set(event.id, card);
  add(card);
  card.scrollIntoView({ block: 'nearest' });
}

async function answer(id, allow) {
  try { await api('/api/approve', { id, allow }); } catch (error) { showError(error); }
}

function startCompare(event) {
  const wrap = el('div', 'compare-wrap');
  const grid = el('div', 'compare-grid');
  const slots = event.models.map((modelName, idx) => {
    const card = el('div', 'compare-card');
    const head = el('div', 'compare-head');
    head.append(el('span', '', `${idx + 1}. ${modelName}`), el('span', 'note', 'running…'));
    const thinkDetails = el('details', 'thought live');
    thinkDetails.hidden = true;
    thinkDetails.open = $('#show-think').checked;
    const thinkSum = el('summary');
    thinkSum.append(icon('think', 'ic-sm'), el('span', '', 'Thinking'));
    const thinkPre = el('pre', '');
    thinkDetails.append(thinkSum, thinkPre);
    const body = el('div', 'compare-body');
    card.append(head, thinkDetails, body);
    grid.append(card);
    return { card, head, thinkDetails, thinkPre, body, text: '', think: '' };
  });
  wrap.append(grid);
  add(wrap);
  state.compares.set(event.id, { wrap, slots });
}

function onEvent(event) {
  if (state.seen.has(event.index)) return;
  state.seen.add(event.index);
  if (
    event.type !== 'done' &&
    event.type !== 'pull_progress' &&
    event.type !== 'changes_updated' &&
    event.type !== 'tree_updated' &&
    event.type !== 'terminals_updated' &&
    event.type !== 'terminal_log' &&
    !state.running
  ) {
    setRunning(true);
  }

  switch (event.type) {
    case 'phase': {
      const chip = $('#status-phase');
      chip.hidden = false;
      chip.textContent = event.label;
      const banner = el('div', 'phase-banner', event.label);
      if (event.model) banner.append(el('small', '', `· ${event.model}`));
      add(banner);
      break;
    }
    case 'status':
      $('#status-text').textContent = event.text;
      break;
    case 'step':
      state.lastStep = `step ${event.index}/${event.total}`;
      $('#status-step').textContent = state.lastStep;
      break;
    case 'thinking_delta':
      if (!state.liveThink) state.liveThink = renderThought('', event.model, true);
      state.liveThink.text += event.text;
      state.liveThink.pre.textContent = state.liveThink.text;
      state.liveThink.pre.scrollTop = state.liveThink.pre.scrollHeight;
      $('#status-text').textContent = 'Thinking…';
      break;
    case 'thinking':
      if (state.liveThink) {
        state.liveThink.pre.textContent = event.text;
        finishThought();
      } else if (event.text) {
        const t = renderThought(event.text, event.model, false);
        t.details.open = $('#show-think').checked;
      }
      break;
    case 'plan':
      renderPlan(event.items);
      break;
    case 'decision':
      renderDecision(event);
      break;
    case 'subagent:start':
    case 'subagent:step':
    case 'subagent:done':
      renderSubagent(event);
      break;
    case 'delta':
      finishThought();
      if (!state.live) {
        const bubble = add(el('div', 'answer'));
        if (event.model) bubble.dataset.author = event.model;
        state.live = { node: bubble, text: '' };
      }
      state.live.text += event.text;
      state.live.node.textContent = state.live.text;
      log.scrollTop = log.scrollHeight;
      break;
    case 'tool_call':
      finishThought();
      if (state.live) {
        const trimmed = state.live.text.replace(/\s*```(?:json)?[\s\S]*$/i, '').replace(/\s*\{\s*"name"[\s\S]*$/, '').trim();
        if (trimmed) state.live.node.textContent = trimmed;
        else state.live.node.remove();
        state.live = null;
      }
      toolBlock(event.name, event.args, event.reason, event.model);
      break;
    case 'check':
      attachCheckBadge(event);
      break;
    case 'metrics':
      renderMetrics(event.metrics);
      break;
    case 'tool_result':
      toolResult(event.result, event.ok);
      break;
    case 'changes_updated':
      state.changes = event.changes || [];
      state.changesTotals = event.totals || { files: 0, added: 0, removed: 0 };
      renderChanges();
      if (state.sideTab === 'files') loadTree().catch(showError);
      break;
    case 'tree_updated':
      loadTree().catch(showError);
      if (state.selected) openFile(state.selected, true);
      break;
    case 'terminals_updated': {
      const terminals = event.terminals || [];
      $('#terminals-btn').hidden = terminals.length === 0;
      $('#terminals-count').textContent = String(terminals.length);
      if (terminalsDialog.open) loadTerminals().catch(showError);
      break;
    }
    case 'terminal_log':
      state.terminalOutputs.set(event.id, event.output || '');
      if (state.viewingTerminal === event.id && !$('#terminal-output').hidden) {
        $('#terminal-output').textContent = event.output || '';
        $('#terminal-output').scrollTop = $('#terminal-output').scrollHeight;
      }
      break;
    case 'text': {
      finishThought();
      dropLive();
      const bubble = add(el('div', 'answer'));
      if (event.model) bubble.dataset.author = event.model;
      format(bubble, event.text || '(Lolly returned an empty answer. Try rephrasing.)');
      break;
    }
    case 'approval':
      approvalCard(event);
      break;
    case 'approval_resolved':
      state.approvals.get(event.id)?.remove();
      state.approvals.delete(event.id);
      if (event.timeout) add(el('div', 'note', 'Approval timed out, so the action was skipped.'));
      break;
    case 'compare_start':
      startCompare(event);
      break;
    case 'compare_thinking': {
      const slot = state.compares.get(event.id)?.slots[event.slot];
      if (!slot) break;
      slot.thinkDetails.hidden = false;
      slot.think += event.text;
      slot.thinkPre.textContent = slot.think;
      slot.thinkPre.scrollTop = slot.thinkPre.scrollHeight;
      break;
    }
    case 'compare_delta': {
      const slot = state.compares.get(event.id)?.slots[event.slot];
      if (!slot) break;
      slot.thinkDetails.classList.remove('live');
      slot.text += event.text;
      slot.body.textContent = slot.text;
      break;
    }
    case 'compare_done': {
      const slot = state.compares.get(event.id)?.slots[event.slot];
      if (!slot) break;
      slot.thinkDetails.classList.remove('live');
      const statusSpan = slot.head.querySelector('.note');
      if (event.error) {
        if (statusSpan) statusSpan.textContent = 'error';
        slot.body.replaceChildren(el('div', 'error', event.error));
      } else {
        if (statusSpan) statusSpan.textContent = 'done';
        format(slot.body, event.text || '(empty reply)');
      }
      break;
    }
    case 'pull_progress':
      updatePullProgress(event);
      break;
    case 'error':
      add(el('div', 'error', event.message));
      break;
    case 'done':
      state.live = null;
      state.planCard = null;
      setRunning(false);
      Promise.all([loadState(), loadTree(), loadChanges()]).catch(showError);
      if (state.selected) openFile(state.selected, true);
      break;
  }
}

function showError(error) {
  add(el('div', 'error', error.message));
}

/* ---------- sidebar, chats, files & changes ---------- */

function setSideTab(tab) {
  state.sideTab = tab;
  $('#tab-files').classList.toggle('active', tab === 'files');
  $('#tab-changes').classList.toggle('active', tab === 'changes');
  $('#tree').hidden = tab !== 'files';
  $('#changes-pane').hidden = tab !== 'changes';
}

$('#tab-files').onclick = () => setSideTab('files');
$('#tab-changes').onclick = () => {
  setSideTab('changes');
  loadChanges().catch(showError);
};

async function renameChat(id, currentTitle) {
  const next = prompt('Chat name:', currentTitle || '');
  if (next === null) return;
  try {
    await api('/api/session/rename', { id, title: next.trim() });
    await loadState();
  } catch (error) { showError(error); }
}

async function removeChat(id) {
  if (!confirm('Delete this chat? Your external project folder will NOT be deleted.')) return;
  try {
    await api('/api/session/delete', { id });
    closeViewer();
    await Promise.all([loadState(), loadTree(), loadHistory(), loadChanges()]);
  } catch (error) { showError(error); }
}

$('#title-btn').onclick = () => {
  const active = state.status?.sessions.find((x) => x.active);
  if (active) renameChat(active.id, active.title || '');
};

async function loadState() {
  const s = await api('/api/state');
  state.status = s;
  if (s.serverVersion !== 2 && !state.staleWarned) {
    state.staleWarned = true;
    add(el('div', 'error', 'An older Lolly server is still running in memory. Stop it (Ctrl+C in its terminal) and run "npm run web" again, then reload this page.'));
  }
  setRunning(s.running);
  $('#auto').checked = s.autoApprove;
  $('#online').textContent = s.online ? 'Ollama connected' : 'Ollama offline';
  $('#online').className = `dot ${s.online ? 'up' : 'down'}`;
  $('#workspace').textContent = s.workspace;
  $('#workspace').title = s.workspace;
  const missing = s.customFolder && s.customFolder !== s.workspace;
  $('#folder-name').textContent = missing ? 'folder not found'
    : s.customFolder ? s.workspace.split(/[\\/]/).filter(Boolean).at(-1) : 'own folder';
  $('#folder').title = missing ? `Missing: ${s.customFolder}` : s.workspace;
  $('#folder').disabled = s.running;

  const tCount = s.terminals || 0;
  $('#terminals-btn').hidden = tCount === 0;
  $('#terminals-count').textContent = String(tCount);

  const models = [...new Set([s.model, ...s.models])];
  $('#model').replaceChildren(...models.map((name) => new Option(name, name, false, name === s.model)));

  const partnerOpts = [new Option('same', '', false, !s.partnerModel)];
  for (const name of [...new Set([...(s.partnerModel ? [s.partnerModel] : []), ...models])]) {
    partnerOpts.push(new Option(name, name, false, name === s.partnerModel));
  }
  $('#partner-model').replaceChildren(...partnerOpts);

  $('#sessions').replaceChildren(...s.sessions.map((session) => {
    const row = el('div', session.active ? 'session-row active' : 'session-row');
    const main = el('button', 'session-main');
    main.append(el('span', 'session-title', session.title || 'New chat'));
    const meta = el('span', 'session-meta');
    meta.append(el('span', '', session.folderName || 'own folder'));
    if (session.changesCount > 0) meta.append(el('span', '', `· ${session.changesCount} chg`));
    main.append(meta);
    main.title = session.id;
    main.onclick = () => switchSession('/api/session/resume', { id: session.id });

    const actions = el('div', 'session-actions');
    const ren = el('button', '', '');
    ren.title = 'Rename chat';
    ren.append(icon('edit', 'ic-xs'));
    ren.onclick = (e) => { e.stopPropagation(); renameChat(session.id, session.title || ''); };
    const del = el('button', '', '');
    del.title = 'Delete chat';
    del.append(icon('trash', 'ic-xs'));
    del.onclick = (e) => { e.stopPropagation(); removeChat(session.id); };
    actions.append(ren, del);

    row.append(main, actions);
    return row;
  }));

  $('#title').textContent = s.sessions.find((x) => x.active)?.title || 'New chat';

  if (s.changesTotals) {
    state.changesTotals = s.changesTotals;
    const badge = $('#changes-badge');
    badge.hidden = s.changesTotals.files === 0;
    badge.textContent = String(s.changesTotals.files);
  }
  if ($('#models-dialog').open) renderModelsModal();
}

async function switchSession(path, body) {
  if (state.running) return;
  try {
    await api(path, body);
    closeViewer();
    app.classList.remove('show-side');
    await Promise.all([loadState(), loadTree(), loadHistory(), loadChanges()]);
  } catch (error) { showError(error); }
}

async function loadTree() {
  const { entries } = await api('/api/tree');
  const byPath = new Map(state.changes.map((c) => [c.path, c.kind]));
  const letter = { added: 'A', modified: 'M', deleted: 'D' };
  const rows = entries.map((entry) => {
    const parts = entry.path.split('/');
    const isDir = entry.type === 'dir';
    const button = el('button', isDir ? 'dir' : entry.path === state.selected ? 'selected' : '');
    button.style.paddingLeft = `${parts.length * 12 - 6}px`;
    button.title = entry.path;
    button.append(el('span', 'tree-label', `${parts.at(-1)}${isDir ? '/' : ''}`));
    const kind = byPath.get(entry.path);
    if (kind) button.append(el('span', `kind-badge kind-${kind}`, letter[kind] || 'M'));
    if (!isDir) button.onclick = () => openFile(entry.path);
    return button;
  });
  $('#tree').replaceChildren(...(rows.length ? rows : [el('div', 'note', 'No files yet. Ask Lolly to make one.')]));
}

async function loadChanges() {
  const data = await api('/api/changes');
  state.changes = data.changes || [];
  state.changesTotals = data.totals || { files: 0, added: 0, removed: 0 };
  renderChanges();
}

function renderChanges() {
  const badge = $('#changes-badge');
  badge.hidden = state.changesTotals.files === 0;
  badge.textContent = String(state.changesTotals.files);

  const pane = $('#changes-pane');
  if (!state.changes.length) {
    pane.replaceChildren(el('div', 'note', 'No edits recorded in this chat yet. Files Lolly creates, modifies, or deletes appear here with +++ / --- diffs.'));
    return;
  }

  const summary = el('div', 'changes-summary');
  summary.append(el('span', '', `${state.changesTotals.files} file(s)`));
  const stats = el('span', 'diff-stats');
  stats.append(
    el('span', 'stat-add', `+${state.changesTotals.added}`),
    el('span', 'stat-del', `-${state.changesTotals.removed}`),
  );
  summary.append(stats);

  const letter = { added: 'A', modified: 'M', deleted: 'D' };
  const rows = state.changes.map((c) => {
    const btn = el('button', c.path === state.selectedChange ? 'change-item selected' : 'change-item');
    btn.title = `${c.kind}: ${c.path}`;
    btn.append(
      el('span', `kind-badge kind-${c.kind}`, letter[c.kind] || 'M'),
      el('span', 'change-path', c.path),
    );
    const st = el('span', 'diff-stats');
    if (c.added > 0) st.append(el('span', 'stat-add', `+${c.added}`));
    if (c.removed > 0) st.append(el('span', 'stat-del', `-${c.removed}`));
    btn.append(st);
    btn.onclick = () => openDiff(c);
    return btn;
  });

  pane.replaceChildren(summary, ...rows);
}

function openDiff(change) {
  state.selected = null;
  state.selectedChange = change.path;
  $('#file-name').textContent = `${change.path} (${change.kind})`;
  const stats = $('#viewer-stats');
  stats.hidden = false;
  stats.replaceChildren(
    el('span', 'stat-add', `+${change.added}`),
    el('span', 'stat-del', `-${change.removed}`),
  );
  $('#file-content').replaceChildren(...change.diff.map((line) => {
    const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    return el('div', `diff-line ${line.type}`, `${sign} ${line.text}`);
  }));
  $('#viewer').hidden = false;
  app.classList.add('viewing');
  app.classList.remove('show-side');
  renderChanges();
}

async function openFile(path, quiet = false) {
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(path)}`);
    state.selected = data.path;
    state.selectedChange = null;
    $('#file-name').textContent = data.path + (data.truncated ? ' (truncated)' : '');
    $('#viewer-stats').hidden = true;
    $('#file-content').replaceChildren(...data.content.split(/\r?\n/).map((line, i) => {
      const row = el('div');
      row.append(el('i', '', String(i + 1)), el('span', '', line));
      return row;
    }));
    $('#viewer').hidden = false;
    app.classList.add('viewing');
    app.classList.remove('show-side');
    await loadTree();
  } catch (error) {
    if (quiet) closeViewer(); else showError(error);
  }
}

function closeViewer() {
  state.selected = null;
  state.selectedChange = null;
  $('#viewer').hidden = true;
  app.classList.remove('viewing');
}

/* ---------- folder picker (native Explorer + web browser) ---------- */

const picker = $('#picker');

function pickerError(error) {
  $('#folder-error').textContent = error?.message || '';
  $('#folder-error').hidden = !error;
}

function folderButton(iconName, label, path) {
  const button = el('button');
  button.append(icon(iconName, 'ic-sm'), el('span', '', label));
  button.title = path;
  button.onclick = () => browse(path);
  return button;
}

async function browse(path) {
  try {
    const data = await api(`/api/folders?path=${encodeURIComponent(path.trim().replace(/^["']|["']$/g, ''))}`);
    pickerError();
    $('#folder-path').value = data.path;
    $('#folder-native').hidden = !data.nativeSupported;
    $('#drives').replaceChildren(...(data.drives || []).map((d) => folderButton('drive', d.name, d.path)));
    $('#shortcuts').replaceChildren(...(data.shortcuts || []).map((s) => folderButton('folder', s.name, s.path)));
    const rows = data.folders.map((f) => folderButton('folder', f.name, f.path));
    if (data.parent) rows.unshift(folderButton('up', 'Up one folder', data.parent));
    $('#folders').replaceChildren(...(rows.length ? rows : [el('div', 'note', 'No subfolders here.')]));
  } catch (error) { pickerError(error); }
}

function openPicker() {
  if (state.running) return;
  picker.showModal();
  browse(state.status?.workspace || '');
}

async function useFolder(folder) {
  try {
    await api('/api/session/folder', { folder });
    picker.close();
    closeViewer();
    await Promise.all([loadState(), loadTree(), loadChanges()]);
    add(el('div', 'note', `Now working in ${state.status.workspace}`));
  } catch (error) { pickerError(error); }
}

$('#folder').onclick = openPicker;
$('#folder-native').onclick = async () => {
  const btn = $('#folder-native');
  const label = btn.querySelector('span');
  const prev = label.textContent;
  btn.disabled = true;
  label.textContent = 'Opening File Explorer…';
  pickerError();
  try {
    const data = await api('/api/folders/native', { initial: $('#folder-path').value });
    if (data.path) {
      $('#folder-path').value = data.path;
      await useFolder(data.path);
    }
  } catch (error) {
    pickerError(error);
  } finally {
    btn.disabled = false;
    label.textContent = prev;
  }
};
$('#folder-mkdir').onclick = async () => {
  const name = prompt('New folder name:');
  if (!name?.trim()) return;
  try {
    const data = await api('/api/folders/mkdir', { parent: $('#folder-path').value, name: name.trim() });
    await browse(data.path);
  } catch (error) { pickerError(error); }
};
$('#folder-go').onclick = () => browse($('#folder-path').value);
$('#folder-path').onkeydown = (event) => {
  if (event.key === 'Enter') browse(event.target.value);
};
$('#folder-use').onclick = () => useFolder($('#folder-path').value);
$('#folder-own').onclick = () => useFolder('');
$('#folder-cancel').onclick = () => picker.close();
$('#folder-cancel-x').onclick = () => picker.close();

/* ---------- models & speed manager ---------- */

const modelsDialog = $('#models-dialog');

function formatBytes(bytes) {
  if (!bytes) return '';
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function renderModelsModal() {
  const s = state.status;
  if (!s) return;
  const free = s.freeRamGB !== undefined ? ` (${s.freeRamGB} GB free)` : '';
  $('#ram-badge').textContent = s.ramGB ? `${s.ramGB} GB RAM${free}` : '';
  $('#ctx-select').value = String(s.numCtx || 4096);
  $('#opt-temp').value = s.temperature ?? 0.1;
  $('#opt-top-p').value = s.topP ?? 0.9;
  $('#opt-repeat').value = s.repeatPenalty ?? 1.1;
  $('#opt-keep').value = s.keepAlive || '10m';

  const installed = s.modelsInfo || [];
  $('#installed-models').replaceChildren(...(installed.length ? installed.map((m) => {
    const row = el('div', 'model-item');
    const info = el('div', 'info');
    const title = el('strong', '', m.name);
    if (m.loaded) {
      const dot = el('span', 'warm-dot');
      dot.title = 'Loaded in memory (warm)';
      title.append(dot);
    }
    const metaParts = [formatBytes(m.sizeBytes), m.parameterSize, m.quantization, m.loaded ? 'warm' : ''].filter(Boolean);
    info.append(title, el('small', '', metaParts.join(' · ') || 'Installed'));
    const useMain = el('button', m.name === s.model ? 'primary mini' : 'mini', m.name === s.model ? 'Main' : 'Use main');
    useMain.onclick = () => api('/api/model', { model: m.name }).then(loadState).catch(showError);
    const usePartner = el('button', m.name === s.partnerModel ? 'primary mini' : 'mini', m.name === s.partnerModel ? 'Along' : 'Alongside');
    usePartner.onclick = () => api('/api/partner-model', { model: m.name === s.partnerModel ? '' : m.name }).then(loadState).catch(showError);
    row.append(info, useMain, usePartner);
    return row;
  }) : [el('div', 'note', s.online ? 'No models installed yet.' : 'Start Ollama ("ollama serve") to list models.')]));

  const installedNames = new Set(installed.map((m) => m.name));
  $('#recommended-models').replaceChildren(...(s.recommendedModels || []).map((rec) => {
    const row = el('div', 'model-item');
    const info = el('div', 'info');
    info.append(el('strong', '', rec.name), el('small', '', `${rec.ram} · ${rec.note}`));
    const has = installedNames.has(rec.name);
    const btn = el('button', 'mini', has ? 'Installed' : 'Pull');
    btn.disabled = has;
    btn.onclick = () => startPull(rec.name);
    row.append(info, btn);
    return row;
  }));

  const mcp = s.mcp || { servers: [], tools: [] };
  $('#mcp-count').textContent = mcp.tools.length ? `${mcp.tools.length} tool(s)` : 'none configured';
  $('#mcp-status').replaceChildren(...(mcp.servers.length ? mcp.servers.map((srv) => {
    const row = el('div', 'model-item');
    const info = el('div', 'info');
    info.append(
      el('strong', '', srv.name),
      el('small', '', srv.error || (srv.tools.length ? srv.tools.join(', ') : 'No tools discovered')),
    );
    row.append(info, el('span', `risk-chip risk-${srv.status === 'ready' ? 'low' : 'high'}`, srv.status));
    return row;
  }) : [el('div', 'note', 'Add .lolly/mcp.json (see mcp.example.json) to connect MCP servers.')]));
}

$('#mcp-restart').onclick = () => api('/api/mcp/restart', {})
  .then(loadState).then(renderModelsModal).catch(showError);

async function openModels() {
  await loadState();
  renderModelsModal();
  modelsDialog.showModal();
}

async function startPull(name) {
  const model = name.trim();
  if (!model) return;
  $('#pull-status').hidden = false;
  $('#pull-label').textContent = `Pulling ${model}…`;
  $('#pull-pct').textContent = '';
  $('#pull-bar').style.width = '4%';
  try {
    await api('/api/models/pull', { model });
  } catch (error) {
    $('#pull-label').textContent = `Error: ${error.message}`;
  }
}

function updatePullProgress(event) {
  $('#pull-status').hidden = false;
  if (event.error) {
    $('#pull-label').textContent = `Failed: ${event.error}`;
    $('#pull-pct').textContent = '';
    return;
  }
  $('#pull-label').textContent = `${event.model}: ${event.status}`;
  if (typeof event.percent === 'number') {
    $('#pull-pct').textContent = `${event.percent}%`;
    $('#pull-bar').style.width = `${event.percent}%`;
  }
  if (event.done) {
    $('#pull-bar').style.width = '100%';
    loadState().catch(showError);
  }
}

$('#models-btn').onclick = openModels;
$('#models-refresh').onclick = () => loadState().then(renderModelsModal).catch(showError);
$('#models-close').onclick = () => modelsDialog.close();
$('#ctx-select').onchange = (event) => {
  api('/api/options', { numCtx: Number(event.target.value) }).then(loadState).catch(showError);
};
$('#opt-save').onclick = () => api('/api/options', {
  temperature: Number($('#opt-temp').value),
  topP: Number($('#opt-top-p').value),
  repeatPenalty: Number($('#opt-repeat').value),
  keepAlive: $('#opt-keep').value.trim(),
}).then(loadState).then(renderModelsModal).catch(showError);
$('#pull-start').onclick = () => startPull($('#pull-name').value);
$('#pull-name').onkeydown = (event) => {
  if (event.key === 'Enter') startPull(event.target.value);
};

// Auto-refresh models list whenever the user clicks the model dropdown.
$('#model').onfocus = () => { loadState().catch(() => {}); };
$('#partner-model').onfocus = () => { loadState().catch(() => {}); };

/* ---------- background terminals modal ---------- */

const terminalsDialog = $('#terminals-dialog');

async function loadTerminals() {
  const { terminals } = await api('/api/terminals');
  $('#terminals-btn').hidden = terminals.length === 0;
  $('#terminals-count').textContent = String(terminals.length);
  $('#terminals-list').replaceChildren(...(terminals.length ? terminals.map((t) => {
    const row = el('div', 'model-item');
    const info = el('div', 'info');
    info.append(el('strong', '', `${t.id} · ${t.command}`), el('small', '', `${t.status}${t.exitCode !== null ? ` (code ${t.exitCode})` : ''} — ${t.lastLine}`));
    const viewBtn = el('button', 'mini', 'View');
    viewBtn.onclick = async () => {
      state.viewingTerminal = t.id;
      const data = await api(`/api/terminals/read?id=${encodeURIComponent(t.id)}`);
      $('#terminal-output').hidden = false;
      $('#terminal-output').textContent = state.terminalOutputs.get(t.id) || data.output;
      $('#terminal-output').scrollTop = $('#terminal-output').scrollHeight;
    };
    const stopBtn = el('button', 'mini', 'Stop');
    stopBtn.disabled = t.status !== 'running';
    stopBtn.onclick = async () => {
      await api('/api/terminals/stop', { id: t.id });
      await loadTerminals();
    };
    row.append(info, viewBtn, stopBtn);
    return row;
  }) : [el('div', 'note', 'No background terminals are open.')]));
}

$('#terminals-btn').onclick = async () => {
  $('#terminal-output').hidden = true;
  await loadTerminals();
  terminalsDialog.showModal();
};
$('#terminals-refresh').onclick = loadTerminals;
$('#terminals-close').onclick = () => terminalsDialog.close();

/* ---------- mode, prompt and commands ---------- */

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.mode-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  const placeholders = {
    chat: 'Ask Lolly, or type / for commands (/task, /along, /folder, /models)',
    task: 'Describe the goal — Lolly will plan a checklist, build step by step, then verify',
    along: 'Ask both your main & alongside models side-by-side…',
  };
  input.placeholder = placeholders[mode] || placeholders.chat;
}

document.querySelectorAll('.mode-chip').forEach((btn) => {
  btn.onclick = () => setMode(btn.dataset.mode);
});

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('lolly-glass', next); } catch {}
}

async function setAuto(enabled) {
  try {
    await api('/api/autoapprove', { enabled });
    $('#auto').checked = enabled;
  } catch (error) { showError(error); }
}

const COMMANDS = {
  '/task': ['plan → build → check mode', () => setMode('task')],
  '/along': ['run two models side-by-side', () => setMode('along')],
  '/chat': ['back to normal chat mode', () => setMode('chat')],
  '/folder': ['choose workspace folder', openPicker],
  '/models': ['pull models & tune speed', openModels],
  '/changes': ['show modified / added / deleted files', () => setSideTab('changes')],
  '/new': ['start a new chat', () => switchSession('/api/session/new', {})],
  '/clear': ['forget this chat’s history', () => switchSession('/api/clear', {})],
  '/auto': ['turn auto-approve on or off', () => setAuto(!$('#auto').checked)],
  '/theme': ['switch light or dark theme', toggleTheme],
  '/files': ['refresh the file list', () => Promise.all([loadTree(), loadChanges()]).catch(showError)],
};

function showCommands() {
  const typed = input.value;
  const matches = typed.startsWith('/') && !typed.includes(' ')
    ? Object.keys(COMMANDS).filter((c) => c.startsWith(typed))
    : [];
  $('#commands').hidden = !matches.length;
  $('#commands').replaceChildren(...matches.map((name) => {
    const button = el('button', '', name);
    button.append(el('span', '', COMMANDS[name][0]));
    button.onclick = () => run(name);
    return button;
  }));
}

function run(name) {
  input.value = '';
  grow();
  showCommands();
  COMMANDS[name][1]();
}

function grow() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}

async function send() {
  let message = input.value.trim();
  if (!message || state.running) return;

  let mode = state.mode;
  if (message.startsWith('/task ')) {
    mode = 'task';
    message = message.slice(6).trim();
  } else if (message.startsWith('/along ')) {
    mode = 'along';
    message = message.slice(7).trim();
  } else if (message.startsWith('/')) {
    const name = Object.keys(COMMANDS).find((c) => c === message);
    if (name) return run(name);
  }
  if (!message) return;

  input.value = '';
  grow();
  showCommands();
  const label = mode === 'task' ? `[Plan & Build] ${message}` : mode === 'along' ? `[Alongside] ${message}` : message;
  const bubble = add(el('div', 'user', label));
  setRunning(true);
  $('#status-text').textContent = mode === 'along' ? 'Sending to both models…' : 'Checking model status…';
  try {
    await api('/api/chat', { message, mode });
  } catch (error) {
    bubble.remove();
    input.value = message;
    setRunning(false);
    showError(error);
  }
}

const stop = () => api('/api/stop', {}).catch(showError);

$('#send').onclick = send;
$('#stop').onclick = stop;
$('#new-session').onclick = () => run('/new');
$('#theme').onclick = toggleTheme;
$('#tree-refresh').onclick = () => Promise.all([loadTree(), loadChanges()]).catch(showError);
$('#close-viewer').onclick = () => { closeViewer(); loadTree().catch(showError); };
$('#menu').onclick = () => app.classList.toggle(matchMedia('(max-width: 820px)').matches ? 'show-side' : 'no-side');
$('#auto').onchange = (event) => setAuto(event.target.checked);
$('#model').onchange = (event) => api('/api/model', { model: event.target.value }).then(loadState).catch(showError);
$('#partner-model').onchange = (event) => api('/api/partner-model', { model: event.target.value }).then(loadState).catch(showError);
input.oninput = () => { grow(); showCommands(); };
input.onkeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
};
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.running) stop();
  const typing = event.target.matches('textarea, input, select') && event.target.value;
  const [id] = state.approvals.keys();
  const key = event.key.toLowerCase();
  if (id && !typing && !event.ctrlKey && !event.metaKey && (key === 'y' || key === 'n')) {
    event.preventDefault();
    answer(id, key === 'y');
  }
});

function connect() {
  const source = new EventSource('/api/events');
  let dropped = false;
  source.onmessage = (message) => onEvent(JSON.parse(message.data));
  source.onerror = () => {
    dropped = true;
    $('#online').textContent = 'reconnecting';
    $('#online').className = 'dot down';
  };
  source.onopen = () => {
    if (!dropped) return;
    dropped = false;
    source.close();
    state.seen.clear();
    start();
  };
}

async function start() {
  try {
    await Promise.all([loadState(), loadHistory(), loadChanges()]);
    await loadTree();
    if (state.running) setRunning(true);
    connect();
  } catch (error) {
    showError(new Error(`Could not reach the Lolly server: ${error.message}. Run "npm run web" and reload.`));
  }
}

try { document.documentElement.dataset.theme = localStorage.getItem('lolly-glass') || 'light'; } catch {}
start();
