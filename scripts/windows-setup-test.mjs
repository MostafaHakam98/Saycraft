import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const manifest = JSON.parse(readFileSync('apps/desktop/resources/windows/tools.json','utf8'));
const nsis = readFileSync('apps/desktop/resources/windows/installer.nsh','utf8');
const ids = [...nsis.matchAll(/!insertmacro JarvisReadTool \$\w+ "(\w+)"/g)].map(match=>match[1]);
assert.deepEqual(ids,manifest.components.map(item=>item.id), 'wizard and execution catalog must offer the same allowlisted options');
assert.match(nsis,/\$\{If\} \$\{Silent\}/);
assert.match(manifest.node.url,/^https:\/\/nodejs\.org\/dist\/v22\./);
assert.match(manifest.node.sha256,/^[a-f0-9]{64}$/);
for(const tool of manifest.components.filter(item=>item.method==='npm')) {
  assert.match(tool.package,/^@(openai|google)\/[a-z-]+$/); assert.match(tool.version,/^\d+\.\d+\.\d+$/);
}
const shell = process.env.JARVIS_POWERSHELL ?? (process.platform==='win32'?'powershell.exe':'pwsh');
// Started from pwsh 7 (as CI's npm step is), Windows PowerShell 5.1 inherits pwsh's module path and cannot load parts of its
// own modules (Get-FileHash goes missing). Without PSModulePath it builds its own default path.
const env = { ...process.env }; if (/powershell(\.exe)?$/i.test(shell)) for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
const result = spawnSync(shell,['-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File','scripts/windows-setup-test.ps1'],{stdio:'inherit',env});
if(result.error) throw new Error('PowerShell is required for setup verification. Set JARVIS_POWERSHELL to a portable pwsh executable.',{cause:result.error});
process.exitCode = result.status ?? 1;
