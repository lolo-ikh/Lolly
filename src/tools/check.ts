import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FileCheckResult {
  checked: boolean;
  ok: boolean;
  checker: string;
  message: string;
}

function clipError(text: string): string {
  const clean = text.replace(/\0/g, '').trim();
  return clean.length > 1200 ? `${clean.slice(0, 1200)}\n... [truncated]` : clean;
}

async function runCheck(
  command: string,
  args: string[],
  checker: string,
  cwd: string,
): Promise<FileCheckResult | null> {
  try {
    await execFileAsync(command, args, {
      cwd,
      timeout: 8_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
    });
    return { checked: true, ok: true, checker, message: 'No syntax errors.' };
  } catch (error) {
    const err = error as { code?: string | number; stderr?: string; stdout?: string; message?: string };
    // Tool not installed (e.g. python missing) -> skip silently instead of failing the edit.
    if (err.code === 'ENOENT') return null;
    const detail = clipError([err.stderr, err.stdout, err.message].filter(Boolean).join('\n'));
    return { checked: true, ok: false, checker, message: detail || `${checker} reported an error.` };
  }
}

function checkCssBraces(text: string): FileCheckResult {
  // Strip comments and quoted strings before counting braces.
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, '');
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth < 0) {
        return { checked: true, ok: false, checker: 'css-braces', message: 'Unexpected closing "}" brace.' };
      }
    }
  }
  if (depth !== 0) {
    return {
      checked: true,
      ok: false,
      checker: 'css-braces',
      message: `Unclosed CSS block: ${depth} missing "}" brace(s).`,
    };
  }
  return { checked: true, ok: true, checker: 'css-braces', message: 'Braces balanced.' };
}

async function checkHtml(text: string, cwd: string): Promise<FileCheckResult> {
  const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = scriptRe.exec(text)) !== null) {
    const typeMatch = /<script([^>]*)>/i.exec(match[0]);
    const attrs = typeMatch?.[1] ?? '';
    if (/type\s*=\s*["']application\/(ld\+)?json["']/i.test(attrs)) {
      try {
        JSON.parse(match[1] ?? '');
      } catch (error) {
        return {
          checked: true,
          ok: false,
          checker: 'html-json-script',
          message: `Inline JSON script #${idx + 1}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      idx++;
      continue;
    }
    const isModule = /type\s*=\s*["']module["']/i.test(attrs);
    const code = match[1] ?? '';
    if (!code.trim()) continue;
    const ext = isModule ? '.mjs' : '.js';
    const tmp = path.join(os.tmpdir(), `lolly-check-${Date.now()}-${idx}${ext}`);
    try {
      await fs.writeFile(tmp, code, 'utf8');
      const res = await runCheck(process.execPath, ['--check', tmp], 'html-script', cwd);
      if (res && !res.ok) {
        return {
          checked: true,
          ok: false,
          checker: 'html-script',
          message: `Inline <script> #${idx + 1}:\n${res.message.replaceAll(tmp, '<inline script>')}`,
        };
      }
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
    idx++;
  }
  return { checked: true, ok: true, checker: 'html', message: 'No inline script errors.' };
}

/**
 * Automatically run a fast, zero-dependency syntax check right after a file is written or edited.
 * Returns null if no checker applies to this file type.
 */
export async function checkFile(absolutePath: string, cwd: string): Promise<FileCheckResult | null> {
  const ext = path.extname(absolutePath).toLowerCase();

  if (ext === '.json') {
    try {
      const text = await fs.readFile(absolutePath, 'utf8');
      JSON.parse(text);
      return { checked: true, ok: true, checker: 'json', message: 'Valid JSON.' };
    } catch (error) {
      return {
        checked: true,
        ok: false,
        checker: 'json',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'].includes(ext)) {
    return runCheck(process.execPath, ['--check', absolutePath], 'node --check', cwd);
  }

  if (ext === '.py') {
    return (
      (await runCheck('python', ['-m', 'py_compile', absolutePath], 'py_compile', cwd)) ??
      (await runCheck('python3', ['-m', 'py_compile', absolutePath], 'py_compile', cwd))
    );
  }

  if (ext === '.css') {
    const text = await fs.readFile(absolutePath, 'utf8');
    return checkCssBraces(text);
  }

  if (ext === '.html' || ext === '.htm') {
    const text = await fs.readFile(absolutePath, 'utf8');
    return checkHtml(text, cwd);
  }

  return null;
}
