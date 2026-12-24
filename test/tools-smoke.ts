// Smoke test for the local tools (no Ollama required).
// Run: node test/tools-smoke.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assessRisk, looksLikeMalformedToolCall, recoverToolCalls } from '../src/agent/agent.ts';
import { pruneMessages } from '../src/agent/context.ts';
import { LessonStore } from '../src/lessons.ts';
import { configureDelegate, delegateTaskTool, runDelegatedTask } from '../src/tools/delegate.ts';
import { mcpManager } from '../src/tools/mcp.ts';
import { validate } from '../src/tools/schema.ts';
import { refreshToolRegistry, toolNames, toolByName } from '../src/tools/index.ts';
import { webFetchTool, webSearchTool } from '../src/tools/web.ts';
import http from 'node:http';
import { config, listSessions, newSession, resumeSession } from '../src/config.ts';
import { splitThinkTags } from '../src/model/ollama.ts';
import { checkFile } from '../src/tools/check.ts';
import { recordLessonTool } from '../src/tools/lessons.ts';
import { parsePlanText, updatePlanTool } from '../src/tools/plan.ts';
import {
  editFile,
  listFiles,
  readFile,
  runCommand,
  searchFiles,
  writeFile,
} from '../src/tools/index.ts';
import { resolveSafe } from '../src/tools/paths.ts';
import {
  closeAllTerminals,
  closeTerminalTool,
  listTerminalsTool,
  openTerminalTool,
  readTerminalTool,
} from '../src/tools/terminals.ts';

await writeFile.execute({ path: 'mock-output.txt', content: 'hello from lolly\n' });

const listed = await listFiles.execute({ path: '.', pattern: 'package.json', limit: 20 });
assert.match(listed, /package\.json/);

const read = await readFile.execute({ path: 'package.json', startLine: 1, endLine: 3 });
assert.match(read, /"name": "lolly"/);

const edited = await editFile.execute({
  path: 'mock-output.txt',
  old_text: 'hello from lolly',
  new_text: 'smoke test passed',
  replace_all: false,
});
assert.match(edited, /Edited mock-output\.txt/);

const found = await searchFiles.execute({ query: 'smoke test', path: '.', limit: 10 });
assert.match(found, /mock-output\.txt:1/);

const command = await runCommand.execute({
  command: 'node --version',
  description: 'check node',
  timeoutMs: 10_000,
});
assert.match(command, /exit 0/);

assert.throws(() => resolveSafe('../outside-lolly'), /outside the workspace/);

for (const name of [
  'open_terminal',
  'read_terminal',
  'list_terminals',
  'close_terminal',
]) {
  assert.ok(toolNames.includes(name), `missing tool ${name}`);
}
assert.ok(toolNames.includes('record_lesson'), 'missing tool record_lesson');

// Risk gate & malformed tool-call detection
assert.equal(assessRisk('delete_file', { path: 'a.txt' }), 'high');
assert.equal(assessRisk('run_command', { command: 'rm -rf dist' }), 'high');
assert.equal(assessRisk('run_command', { command: 'npm test' }), 'medium');
assert.equal(assessRisk('write_file', { path: 'src/app.ts' }), 'low');
assert.equal(looksLikeMalformedToolCall('{"name":"write_file","arguments":{"path":'), true);
assert.equal(looksLikeMalformedToolCall('All done!'), false);

// Context pruning keeps recent messages intact and compacts verbose older tool output
const pruned = pruneMessages([
  { role: 'system', content: 'system rules' },
  { role: 'tool', content: 'x'.repeat(5_000), tool_name: 'read_file' },
  { role: 'user', content: 'latest request' },
], 2048);
assert.equal(pruned.messages[0]?.content, 'system rules');
assert.ok((pruned.messages[1]?.content.length ?? 0) < 1_000);
assert.match(pruned.messages[1]?.content ?? '', /trimmed \d+ chars/);
assert.equal(pruned.messages.at(-1)?.content, 'latest request');
assert.equal(pruned.compacted, true);

// Persistent lesson store
const lessonTmp = path.join(os.tmpdir(), `lolly-lessons-${Date.now()}`);
try {
  const store = new LessonStore(path.join(lessonTmp, '.lolly/memory.json'));
  assert.equal((await store.add('Use Node 24 strip types', 'tooling')).added, true);
  assert.equal((await store.add('Use Node 24 strip types', 'tooling')).added, false);
  assert.equal((await store.add('Prefer dark theme', 'preference')).added, true);
  const reloaded = new LessonStore(path.join(lessonTmp, '.lolly/memory.json'));
  await reloaded.load();
  assert.equal(reloaded.list().length, 2);
  assert.match(reloaded.context(), /Use Node 24 strip types/);
} finally {
  fs.rmSync(lessonTmp, { recursive: true, force: true });
}

const recovered = recoverToolCalls({
  content: '{"name":"open_terminal","parameters":{"command":"node --version"}}',
  thinking: '',
  toolCalls: [],
});
assert.equal(recovered.toolCalls.length, 1);
assert.equal(recovered.toolCalls[0]?.name, 'open_terminal');
assert.deepEqual(recovered.toolCalls[0]?.arguments, { command: 'node --version' });

const loose = recoverToolCalls({
  content: '{"name":"open_terminal","parameters":{"command":"node -e console.log("HELLO")"}}',
  thinking: '',
  toolCalls: [],
});
assert.equal(loose.toolCalls[0]?.name, 'open_terminal');
assert.equal(loose.toolCalls[0]?.arguments.command, 'node -e console.log("HELLO")');

// Prose followed by embedded JSON tool call (exact qwen2.5-coder:7b shape)
const proseAndJson = recoverToolCalls({
  content: 'Great! Let\'s create the website.\n\n{"name": "write_file", "arguments": {"path":"index.html", "content":"<!DOCTYPE html>\\n<html><body>Hi</body></html>", "reason":"Create landing page"}}',
  thinking: '',
  toolCalls: [],
});
assert.equal(proseAndJson.toolCalls.length, 1);
assert.equal(proseAndJson.toolCalls[0]?.name, 'write_file');
assert.equal(proseAndJson.toolCalls[0]?.arguments.path, 'index.html');
assert.equal(proseAndJson.content, "Great! Let's create the website.");
assert.ok(!proseAndJson.content.includes('write_file'));

// Prose followed by fenced JSON tool call
const fencedAfterProse = recoverToolCalls({
  content: 'Opening the file now.\n```json\n{"name":"open_terminal","arguments":{"command":"code index.html","description":"Open in VS Code"}}\n```',
  thinking: '',
  toolCalls: [],
});
assert.equal(fencedAfterProse.toolCalls.length, 1);
assert.equal(fencedAfterProse.toolCalls[0]?.name, 'open_terminal');
assert.equal(fencedAfterProse.content, 'Opening the file now.');

// Multiple embedded tool calls in one reply
const multi = recoverToolCalls({
  content: 'Creating HTML and CSS.\n{"name":"write_file","arguments":{"path":"a.html","content":"<h1>Hi</h1>"}}\n{"name":"write_file","arguments":{"path":"a.css","content":"h1{color:red}"}}',
  thinking: '',
  toolCalls: [],
});
assert.equal(multi.toolCalls.length, 2);
assert.equal(multi.toolCalls[1]?.arguments.path, 'a.css');

// Thinking tags extraction
const split = splitThinkTags('<think>Check file first.</think>\nI will inspect package.json.');
assert.equal(split.thinking, 'Check file first.');
assert.equal(split.content, 'I will inspect package.json.');

// Plan parsing & update_plan tool
assert.ok(toolNames.includes('update_plan'), 'missing tool update_plan');
const planItems = parsePlanText('1. Create skeleton\n2. Add logic\n3. Run tests');
assert.equal(planItems.length, 3);
assert.equal(planItems[0]?.text, 'Create skeleton');
const planOut = await updatePlanTool.execute({
  items: [
    { text: 'Create skeleton', status: 'done' },
    { text: 'Add logic', status: 'in_progress' },
  ],
});
assert.match(planOut, /1\/2 done/);

// Auto-check syntax validation
const checkTmp = path.join(os.tmpdir(), `lolly-check-${Date.now()}`);
fs.mkdirSync(checkTmp, { recursive: true });
try {
  const badJson = path.join(checkTmp, 'bad.json');
  fs.writeFileSync(badJson, '{bad json', 'utf8');
  const badJsonRes = await checkFile(badJson, checkTmp);
  assert.equal(badJsonRes?.ok, false);

  const goodJs = path.join(checkTmp, 'good.js');
  fs.writeFileSync(goodJs, 'export const x = 42;\n', 'utf8');
  const goodJsRes = await checkFile(goodJs, checkTmp);
  assert.equal(goodJsRes?.ok, true);

  const badJs = path.join(checkTmp, 'bad.js');
  fs.writeFileSync(badJs, 'function broken( {\n', 'utf8');
  const badJsRes = await checkFile(badJs, checkTmp);
  assert.equal(badJsRes?.ok, false);

  const badCss = path.join(checkTmp, 'bad.css');
  fs.writeFileSync(badCss, '.a { color: red;\n', 'utf8');
  const badCssRes = await checkFile(badCss, checkTmp);
  assert.equal(badCssRes?.ok, false);

  const badHtml = path.join(checkTmp, 'bad.html');
  fs.writeFileSync(badHtml, '<html><script>const x = (;</script></html>', 'utf8');
  const badHtmlRes = await checkFile(badHtml, checkTmp);
  assert.equal(badHtmlRes?.ok, false);
} finally {
  fs.rmSync(checkTmp, { recursive: true, force: true });
}

const quick = await openTerminalTool.execute({
  command: `node -e "console.log('terminal ok')"`,
  description: 'verify terminal output',
  initialWaitMs: 1200,
});
assert.match(quick, /Opened terminal \S+/);
const quickId = quick.match(/Opened terminal (\S+)/)?.[1] ?? '';
assert.ok(quickId, 'terminal id was not returned');
const quickOutput = await readTerminalTool.execute({ terminal_id: quickId, lines: 20 });
assert.match(quickOutput, /terminal ok/);
assert.match(quickOutput, /exited \(code 0\)/);

const watcher = await openTerminalTool.execute({
  command: `node -e "setInterval(() => console.log('tick'), 200)"`,
  description: 'verify a running terminal can be inspected and stopped',
  initialWaitMs: 700,
});
const watcherId = watcher.match(/Opened terminal (\S+)/)?.[1] ?? '';
assert.ok(watcherId, 'watcher terminal id was not returned');
const watcherOutput = await readTerminalTool.execute({ terminal_id: watcherId, lines: 10 });
assert.match(watcherOutput, /running \(pid/);
assert.match(watcherOutput, /tick/);
assert.match(listTerminalsTool.execute({}), /running \(pid/);
assert.match(await closeTerminalTool.execute({ terminal_id: watcherId }), /Stopped terminal/);

// Web tools: SSRF/local-host guard, protocol guard, and HTML-to-text extraction
assert.ok(toolNames.includes('web_search'), 'missing tool web_search');
assert.ok(toolNames.includes('web_fetch'), 'missing tool web_fetch');
await assert.rejects(
  () => webFetchTool.execute({ url: 'http://127.0.0.1:9999/x', maxChars: 500 }),
  /private\/local host/,
);
await assert.rejects(
  () => webFetchTool.execute({ url: 'file:///C:/example.txt', maxChars: 500 }),
  /Only http and https/,
);
const webServer = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(
    '<html><head><title>Lolly Web</title><style>.a{}</style></head>' +
    '<body><h1>Hello</h1><p>Fresh &amp; clean docs.</p><script>ignore me</script></body></html>',
  );
});
await new Promise<void>((resolve) => webServer.listen(0, '127.0.0.1', resolve));
const prevAllow = process.env.LOLLY_ALLOW_LOCAL_FETCH;
try {
  process.env.LOLLY_ALLOW_LOCAL_FETCH = '1';
  const port = (webServer.address() as { port: number }).port;
  const fetched = await webFetchTool.execute({ url: `http://127.0.0.1:${port}/docs`, maxChars: 1000 });
  assert.match(fetched, /Title: Lolly Web/);
  assert.match(fetched, /Fresh & clean docs/);
  assert.ok(!fetched.includes('ignore me'));
} finally {
  if (prevAllow === undefined) delete process.env.LOLLY_ALLOW_LOCAL_FETCH;
  else process.env.LOLLY_ALLOW_LOCAL_FETCH = prevAllow;
  await new Promise<void>((resolve) => webServer.close(() => resolve()));
}

// MCP stdio client: dynamic tool discovery + remote tool call
const mcpTmp = path.join(os.tmpdir(), `lolly-mcp-${Date.now()}`);
const savedWorkdir = config.workdir;
try {
  fs.mkdirSync(path.join(mcpTmp, '.lolly'), { recursive: true });
  fs.writeFileSync(path.join(mcpTmp, 'mcp-demo.mjs'), [
    "let buffer = '';",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk.toString();",
    "  const lines = buffer.split('\\n'); buffer = lines.pop();",
    "  for (const line of lines) { if (!line.trim()) continue; const req = JSON.parse(line);",
    "    let result = {};",
    "    if (req.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } };",
    "    else if (req.method === 'tools/list') result = { tools: [{ name: 'ping', description: 'Say pong', inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'Echo text' } }, required: ['message'] } }] };",
    "    else if (req.method === 'tools/call') result = { content: [{ type: 'text', text: 'pong: ' + (req.params?.arguments?.message ?? '') }] };",
    "    if (req.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');",
    "  }",
    "});",
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(mcpTmp, '.lolly', 'mcp.json'), JSON.stringify({
    mcpServers: {
      demo: { command: process.execPath, args: [path.join(mcpTmp, 'mcp-demo.mjs')], timeoutMs: 5000 },
    },
  }), 'utf8');
  config.workdir = mcpTmp;
  await mcpManager.start();
  refreshToolRegistry();
  assert.ok(toolNames.includes('mcp__demo__ping'), `MCP tool not discovered: ${toolNames.join(',')}`);
  const mcpTool = toolByName.get('mcp__demo__ping');
  assert.ok(mcpTool, 'MCP tool missing from registry');
  assert.match(await mcpTool.execute({ message: 'hi' }), /pong: hi/);
} finally {
  mcpManager.stop();
  refreshToolRegistry();
  config.workdir = savedWorkdir;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.rmSync(mcpTmp, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// Multi-agent delegation: tool schema, role-bounded run, and subagent lifecycle events
assert.ok(toolNames.includes('delegate_task'), 'missing tool delegate_task');
assert.equal(validate(delegateTaskTool, { role: 'reviewer', goal: 'Review changes' }).role, 'reviewer');
assert.throws(() => validate(delegateTaskTool, { role: 'unknown', goal: 'x' }), /role/);

const subEvents: string[] = [];
configureDelegate({ emit: (event) => subEvents.push(event.type) });
const fakeOllama = http.createServer((req, res) => {
  if (req.url === '/api/ps') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
    return;
  }
  if (req.url === '/api/chat') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'fake',
      done: true,
      message: { role: 'assistant', content: '1. Read src/config.ts\n2. Run npm test' },
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => fakeOllama.listen(0, '127.0.0.1', resolve));
const savedHost = config.host;
try {
  config.host = `http://127.0.0.1:${(fakeOllama.address() as { port: number }).port}`;
  const report = await runDelegatedTask({ role: 'planner', goal: 'Plan a quick check', max_steps: 2 });
  assert.match(report, /PLANNER sub-agent/);
  assert.match(report, /Read src\/config\.ts/);
  assert.deepEqual(subEvents, ['subagent:start', 'subagent:step', 'subagent:done']);
} finally {
  configureDelegate({ emit: null });
  config.host = savedHost;
  await new Promise<void>((resolve) => fakeOllama.close(() => resolve()));
}

const savedConfig = {
  workdir: config.workdir,
  workdirExplicit: config.workdirExplicit,
  workspacesRoot: config.workspacesRoot,
  sessionId: config.sessionId,
  historyFile: config.historyFile,
  historyExplicit: config.historyExplicit,
};
const testRoot = path.join(os.tmpdir(), `lolly-sessions-${Date.now()}`);
try {
  config.workspacesRoot = testRoot;
  const dir = newSession('smoke-session');
  assert.equal(path.basename(dir), 'smoke-session');
  assert.equal(config.sessionId, 'smoke-session');
  assert.equal(config.historyFile, path.join(dir, '.lolly/history.json'));
  assert.ok(fs.existsSync(path.join(dir, '.lolly/session.json')));
  assert.ok(listSessions().includes('smoke-session'));
  assert.equal(resumeSession('smoke-session'), dir);
  assert.match(await recordLessonTool.execute({ text: 'Smoke lesson', category: 'bug' }), /Recorded lesson/);
  assert.ok(fs.existsSync(path.join(dir, '.lolly/memory.json')));
} finally {
  closeAllTerminals();
  Object.assign(config, savedConfig);
  fs.rmSync(testRoot, { recursive: true, force: true });
}

console.log('Tool smoke test passed.');
