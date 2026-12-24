import path from 'node:path';
import { config } from '../config.ts';

const IGNORED = new Set([
  'node_modules',
  '.git',
  '.lolly',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
]);

/** Resolve a user/model supplied path and refuse anything outside the workspace. */
export function resolveSafe(input: string): string {
  const target = String(input ?? '.');
  const absolute = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(config.workdir, target);
  const root = config.workdir;

  if (absolute !== root && !absolute.startsWith(root + path.sep)) {
    throw new Error(
      `Refusing to access "${target}": it is outside the workspace (${root})`,
    );
  }
  return absolute;
}

export function relative(absolute: string): string {
  const value = path.relative(config.workdir, absolute);
  return value === '' ? '.' : value.split(path.sep).join('/');
}

export function isIgnored(name: string): boolean {
  return IGNORED.has(name);
}
