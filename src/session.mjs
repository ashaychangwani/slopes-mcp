import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const sessionFile = process.env.SLOPES_SESSION_FILE || join(homedir(), '.config', 'slopes-mcp', 'session');

export async function saveSession(authorization) {
  await mkdir(dirname(sessionFile), { recursive: true, mode: 0o700 });
  const tempFile = `${sessionFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempFile, `${authorization}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tempFile, sessionFile);
  } finally {
    await rm(tempFile, { force: true });
  }
}

export async function readSession() {
  let authorization;
  try {
    authorization = (await readFile(sessionFile, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not read the local Slopes session file.');
  }
  if (!authorization || /[\r\n]/.test(authorization)) {
    throw new Error('Run npm run login in the Slopes MCP folder to sign in.');
  }
  return authorization;
}
