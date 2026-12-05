// Verify the cross-built payload and PE metadata; this is not native Windows acceptance.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';

const root = resolve('.');
const version = JSON.parse(await readFile(join(root, 'package.json'))).version;
const appRoot = resolve(process.argv[2] ?? 'apps/desktop/release/win-unpacked');
const manifest = JSON.parse(await readFile(join(appRoot, 'resources/app/package.json')));
assert.equal(manifest.version, version);
assert.equal(manifest.main, 'dist/main.cjs');
const sha256 = data => createHash('sha256').update(data).digest('hex');
async function compareDist(relative = '') {
  let count = 0;
  for (const entry of await readdir(join(root, 'apps/desktop/dist', relative), { withFileTypes: true })) {
    const file = join(relative, entry.name);
    if (entry.isDirectory()) count += await compareDist(file);
    // Source maps and type declarations are build output, not runtime payload; packaging leaves both out.
    else if (!file.endsWith('.map') && !file.endsWith('.d.ts')) {
      assert.equal(sha256(await readFile(join(appRoot, 'resources/app/dist', file))), sha256(await readFile(join(root, 'apps/desktop/dist', file))), `Stale payload: ${file}`);
      count++;
    }
  }
  return count;
}
for (const name of ['Install-Tools.ps1', 'Setup-Helpers.ps1', 'tools.json', 'tool-sources.html']) {
  assert.equal(sha256(await readFile(join(appRoot, 'resources/setup', name))), sha256(await readFile(join(root, 'apps/desktop/resources/windows', name))), `Stale setup resource: ${name}`);
}
const count = await compareDist();
console.log(`PASS ${count} packaged app files match the fresh source build byte-for-byte; manifest version ${version}`);

async function inspectPe(file, expectedMachine) {
  const bytes = await readFile(file);
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ');
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.toString('ascii', pe, pe + 4), 'PE\0\0');
  const machine = bytes.readUInt16LE(pe + 4);
  if (expectedMachine) assert.equal(machine, expectedMachine);
  const resources = NtExecutableResource.from(NtExecutable.from(bytes));
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  assert.ok(versions.length);
  for (const info of versions) {
    for (const language of info.getAllLanguagesForStringValues()) {
      const strings = info.getStringValues(language);
      assert.equal(strings.ProductName, 'Jarvis');
      assert.ok([version, `${version}.0`].includes(strings.FileVersion));
      assert.ok([version, `${version}.0`].includes(strings.ProductVersion));
      console.log(`PASS ${file}: ${strings.ProductName} ${strings.ProductVersion}, FileVersion ${strings.FileVersion}, machine 0x${machine.toString(16)}`);
    }
  }
  assert.ok(resources.entries.some(entry => entry.type === 14), 'Missing executable icon');
  const optional = pe + 24;
  const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
  assert.equal(bytes.readUInt32LE(directories + 4 * 8 + 4), 0, 'Expected unsigned test build');
  console.log(`PASS executable icon present, unsigned; ${file}: ${(await stat(file)).size} bytes; SHA256 ${sha256(bytes)}`);
}
await inspectPe(join(appRoot, 'Jarvis.exe'), 0x8664);
await inspectPe(resolve(process.argv[3] ?? `apps/desktop/release/Jarvis-Setup-${version}-x64.exe`));
