// Preserve npm's raw findings. Permit only the reviewed, time-limited build-tool exception below.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { packagingGlobMitigation } from './patch-packaging-globs.mjs';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const audit = args => {
  const r = spawnSync(npm, ['audit', '--json', ...args], { encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error) throw r.error;
  const report = JSON.parse(r.stdout);
  if (report.error || !report.metadata || !report.vulnerabilities) throw new Error('npm audit did not return a complete report.');
  return report;
};
const report = audit([]), runtime = audit(['--omit=dev']);
mkdirSync('.tmp', { recursive: true });
writeFileSync('.tmp/dependency-audit.json', JSON.stringify(report, null, 2));
writeFileSync('.tmp/dependency-audit-runtime.json', JSON.stringify(runtime, null, 2));
if (runtime.metadata.vulnerabilities.total) throw new Error('Runtime dependency advisories must be resolved.');
if (!report.metadata.vulnerabilities.total) { console.log('Dependency audit passed: no reported advisories.'); process.exit(0); }
packagingGlobMitigation();
// Reviewed exception, 2026-12-05. GHSA-c6wh-w8c3-cv3g (glob <=14.0.5, moderate: an absolute `ignore` pattern is bypassed
// when the root path contains braces) reaches only packaging tools: @electron/asar 3.4.1, which electron-builder 26.18.0
// (the latest) pins, and rimraf 2 under electron-winstaller's temp. electron-builder packs with createPackageFromStreams,
// which never crawls with glob, and rimraf passes no ignore patterns, so the bypass cannot occur here. Recheck when
// electron-builder moves to @electron/asar 4 (glob ^14.0.2).
if (Date.now() >= Date.parse('2027-01-05T00:00:00Z')) throw new Error('Build-tool advisory exception expired: recheck GHSA-c6wh-w8c3-cv3g and electron-builder.');
const expected = new Set(['glob','@electron/asar','@electron/universal','app-builder-lib','dmg-builder','electron-builder','electron-builder-squirrel-windows','electron-winstaller','rimraf','temp']);
let advisory = false;
for (const [name, entry] of Object.entries(report.vulnerabilities)) {
  if (!expected.has(name) || entry.severity !== 'moderate') throw new Error(`Unreviewed dependency advisory: ${name}`);
  for (const via of entry.via) {
    if (typeof via === 'string') { if (!expected.has(via)) throw new Error(`Unreviewed dependency path: ${via}`); }
    else if (name === 'glob' && via.url === 'https://github.com/advisories/GHSA-c6wh-w8c3-cv3g' && via.range === '<=14.0.5' && via.severity === 'moderate') advisory = true;
    else throw new Error(`Unreviewed dependency advisory in ${name}`);
  }
}
if (!advisory) throw new Error('Expected build-tool advisory was not present; review the exception.');
console.log(`Runtime audit clean. ${report.metadata.vulnerabilities.total} build-tool entries remain reported for GHSA-c6wh-w8c3-cv3g; reviewed as unreachable, expires 2027-01-05. This is NOT a clean whole-tree scan.`);
