import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Read a JSON file the build puts next to the code. */
export function readData<T>(name: string): T {
  return JSON.parse(readFileSync(join(__dirname, 'data', name), 'utf8')) as T;
}
