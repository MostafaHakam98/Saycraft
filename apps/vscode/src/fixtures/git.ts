import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
/**
 * Git for tests, chosen the way Jarvis chooses it (checkpoints.ts, catchup/collect.ts): the guarded safe-git wrapper where a
 * developer machine provides it, plain Git everywhere else, such as CI runners.
 */
export async function testGit(args: string[]): Promise<{ stdout: string; stderr: string }> {
  try { return await exec('safe-git', args); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return exec('git', args); }
}
