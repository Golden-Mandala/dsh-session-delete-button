import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = await readFile(join(root, 'client-ui.js'), 'utf8');
const contract = (await readFile(join(root, 'remote-contract.js'), 'utf8')).replace('export function makeRemoteContribution', 'function makeRemoteContribution');
if (source.split('/*__SHARED_REMOTE_CONTRACT__*/').length !== 2) throw new Error('Exactly one shared-contract insertion required.');
await writeFile(join(root, 'client.js'), source.replace('/*__SHARED_REMOTE_CONTRACT__*/', contract), 'utf8');
console.log('Built client.js with the exact shared strict wire contract; no third-party browser runtime imports.');
