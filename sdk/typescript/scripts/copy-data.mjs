// Puts the data the SDKs share next to the compiled code.
import { cpSync, mkdirSync } from 'node:fs';

const root = new URL('../../../', import.meta.url);
const data = new URL('../dist/data/', import.meta.url);

mkdirSync(data, { recursive: true });
for (const file of ['assets/pricing.json', 'sdk/shared/redaction.json', 'sdk/shared/tokens.json']) {
  cpSync(new URL(file, root), new URL(file.split('/').at(-1), data));
}
