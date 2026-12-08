import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Replace private app metadata only after its complete value reaches disk. */
export function writePrivateJson(path: string, value: unknown): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(file, JSON.stringify(value)); fsyncSync(file); }
    finally { closeSync(file); }
    renameSync(temporary, path);
    const folder = openSync(directory, 'r');
    try { fsyncSync(folder); }
    finally { closeSync(folder); }
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Already renamed or never created. */ }
    throw error;
  }
}
