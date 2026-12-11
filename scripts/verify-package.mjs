import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { makeRemoteContribution } from '../remote-contract.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const runtimeFiles = [
  'package.json', 'index.js', 'client.js', 'core.js', 'runtime-adapter.js',
  'remote-contract.js', 'win32-delete.js', 'cordis.patch.yml', 'icon.svg',
  'locale/en.json', 'locale/zh.json', 'README.md', 'COMPATIBILITY.md', 'SECURITY.md', 'LICENSE',
];
const sourceFiles = [
  'index.js', 'client-ui.js', 'client.js', 'core.js', 'runtime-adapter.js',
  'remote-contract.js', 'win32-delete.js', 'scripts/build-client.mjs',
  'scripts/verify-package.mjs', 'tests/client-ui.test.mjs',
  'tests/client-remote.test.mjs', 'tests/deletion.test.mjs', 'tests/runtime-compat.test.mjs',
];

assert.equal(manifest.name, 'dsh-session-delete-button');
assert.notEqual(manifest.private, true);
assert.equal(manifest.license, 'MIT');
assert.equal(manifest.type, 'module');
assert.deepEqual(manifest.repository, {
  type: 'git',
  url: 'git+https://github.com/Golden-Mandala/dsh-session-delete-button.git',
});
assert.equal(manifest.homepage, 'https://github.com/Golden-Mandala/dsh-session-delete-button#readme');
assert.equal(manifest.bugs.url, 'https://github.com/Golden-Mandala/dsh-session-delete-button/issues');
// DSH includes prereleases when matching ranges; exclude even the first 0.2.3 prerelease.
assert.equal(manifest.engines.dsh, '>=0.2.2-rc.1 <0.2.3-0');
assert.deepEqual(manifest.os, ['win32']);
assert.deepEqual(manifest.cpu, ['x64']);
assert.equal(manifest.packageManager, 'pnpm@11.28.5');
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
assert.equal(manifest.dsh.client.platform, 'web');
assert.deepEqual(manifest.dsh.client.external, ['@deepseek-ai/dsh-client-ui-primitives']);
assert.deepEqual(manifest.dependencies, {
  '@deepseek-ai/cordis': '4.1.0',
  '@deepseek-ai/dsh-typert-protocol': '0.2.2-rc.1',
  koffi: '3.1.1',
  '@koromix/koffi-win32-x64': '3.1.1',
});
assert.deepEqual(manifest.devDependencies, {
  '@deepseek-ai/dsh-schedule': '0.2.2-rc.1',
  '@deepseek-ai/dsh-session': '0.2.2-rc.1',
});
assert.equal(manifest.exports['.'], './index.js');
assert.equal(manifest.exports['./client'], './client.js');
assert.deepEqual(manifest.files, [
  'index.js', 'client.js', 'core.js', 'runtime-adapter.js', 'remote-contract.js',
  'win32-delete.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'COMPATIBILITY.md', 'SECURITY.md', 'LICENSE',
]);
for (const file of [...runtimeFiles, 'client-ui.js', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.gitignore', '.gitattributes', 'SECURITY.md', '.github/workflows/check.yml']) {
  assert((await stat(join(root, file))).isFile(), `Missing required file: ${file}`);
}

const source = await readFile(join(root, 'client-ui.js'), 'utf8');
const contract = (await readFile(join(root, 'remote-contract.js'), 'utf8'))
  .replace('export function makeRemoteContribution', 'function makeRemoteContribution');
const client = await readFile(join(root, 'client.js'), 'utf8');
assert.equal(client, source.replace('/*__SHARED_REMOTE_CONTRACT__*/', contract));
assert(!client.includes('/*__SHARED_REMOTE_CONTRACT__*/'));
assert(client.includes("id: 'dsh-session-delete-button'"));
assert(client.includes("['sidebar.workspaces.session.row.action','dsh-session-delete-button.row.simple-confirm-v3',150,RowAction]"));
assert(client.includes('dsh-session-delete-button.confirm.simple-confirm-v3'));
assert(client.includes('.ds-session-delete-dialog::backdrop{background:transparent;backdrop-filter:none}'));
assert(client.includes("tooltip: '仅删除会话信息，保留工作区文件'"));
assert(client.includes("running: '正在运行的不能删除'"));
assert(client.includes('props.useSessions(snapshot => snapshot)'));
assert(client.includes('props.useSessionStatus(snapshot => snapshot)'));
assert(client.includes("const { Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives');"));
assert(client.includes("h(Tooltip, { label:tooltip, side:'bottom', align:'end', delayMs:500, portal:true }"));
assert(!client.includes('title:tooltip'));
assert(!/acknowledged|setPhrase|phraseLabel|type:'checkbox'|ds-session-delete-phrase/.test(client));
assert(client.includes("if (result.status === 'deleted') dismiss();"));
assert(client.includes("await ctx.inject(['remote.sessionRecords'], ctx => {"));
assert(client.includes('const records = ctx.remote.sessionRecords;'));
assert(client.includes('await records[method](request)'));

const contribution = makeRemoteContribution();
assert.equal(contribution.package, manifest.name);
for (const descriptor of contribution.descriptors) {
  assert(descriptor.id.startsWith(`${manifest.name}#`));
  assert(descriptor.result.typeSymbol.startsWith(`${manifest.name}#`));
  for (const parameter of descriptor.parameters) {
    assert(parameter.codec.typeSymbol.startsWith(`${manifest.name}#`));
  }
}
const host = await readFile(join(root, 'index.js'), 'utf8');
assert(host.includes("export const name = 'dsh-session-delete-button';"));
assert(host.includes("name: 'session_records', deferLoading: true"));
assert(!/measurePrompt|beforeTokens|afterTokens|tokenMeter|systemPrompt/.test(host));
for (const language of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(join(root, 'locale', `${language}.json`), 'utf8'));
  assert.equal(locale.meta.title, manifest.name);
  assert(locale.meta.description.trim());
}
const icon = await readFile(join(root, 'icon.svg'), 'utf8');
assert(icon.startsWith('<svg ') && icon.includes('viewBox="0 0 64 64"'));
assert(!/\b(?:href|script|image)\b/i.test(icon));
const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8');
assert(/^\- insert:/m.test(patch));
assert(patch.includes('id: dsh-session-delete-button'));
assert(patch.includes("name: 'dsh-session-delete-button'"));

for (const file of sourceFiles) {
  const checked = spawnSync(process.execPath, ['--check', join(root, file)], { cwd: root, stdio: 'inherit' });
  if (checked.error) throw checked.error;
  assert.equal(checked.status, 0, `Syntax check failed: ${file}`);
}
for (const file of [...runtimeFiles, 'client-ui.js', ...sourceFiles.filter(file => file.startsWith('tests/'))]) {
  const data = await readFile(join(root, file), 'utf8');
  assert(!data.includes('@' + 'local/'), `Local package identity in ${file}`);
  assert(!/(?:[A-Z]:\\+Users\\+[^\\]+|[A-Z]:\\+workspace\\+|app\.asar)/i.test(data), `Personal installation path in ${file}`);
  assert(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(data), `Private key in ${file}`);
}
const entries = [];
for (const name of runtimeFiles) {
  const data = await readFile(join(root, name));
  entries.push({ name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
}
console.log(JSON.stringify({
  package: manifest.name, version: manifest.version, files: entries,
  checks: 'syntax/manifest/resources/identity/shared wire/tooltip/confirmation/privacy passed',
}, null, 2));
