import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPidAlive } from './daemon_client.mjs';

const sleep = new Int32Array(new SharedArrayBuffer(4));
const heldSyncLocks = new Set();
const RETRY_MS = 25;
const LOCK_WAIT_MS = 2000;
const WINDOWS = process.platform === 'win32';
const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function isTransientWindowsLockError(error) {
  return WINDOWS && TRANSIENT_LOCK_CODES.has(error?.code);
}

function removeLockFile(file) {
  try {
    rmSync(file, { force: true, maxRetries: 5, retryDelay: 10 });
  } catch (error) {
    if (!isTransientWindowsLockError(error) && error?.code !== 'ENOENT') throw error;
  }
}

function readOwner(file) {
  let stat;
  try {
    stat = lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (isTransientWindowsLockError(error)) return null;
    throw error;
  }
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Swarm lock must be a regular file.');
  let fd;
  try {
    fd = openSync(file, 'r');
    const { ino, ctimeMs, mtimeMs } = fstatSync(fd);
    let owner;
    try { owner = JSON.parse(readFileSync(fd, 'utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return { pid: owner?.pid, time: owner?.time ?? mtimeMs, generation: `${ino}-${ctimeMs}-${owner?.nonce ?? ''}` };
  } catch (error) {
    if (error.code === 'ENOENT' || isTransientWindowsLockError(error)) return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function tryLock(file) {
  let fd;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if (isTransientWindowsLockError(error)) return {};
    if (error.code !== 'EEXIST') throw error;
    const owner = readOwner(file);
    if (owner?.pid === process.pid) return { local: true };
    if (owner && (Number.isInteger(owner.pid) ? !isPidAlive(owner.pid) : Date.now() - owner.time > 5000)) {
      // Serialize reclaimers, then verify that the stale generation still owns this path.
      const claim = tryLock(`${file}.reclaim`);
      if (claim.release) {
        try {
          if (readOwner(file)?.generation === owner.generation) removeLockFile(file);
        } finally {
          claim.release();
        }
      }
    }
    return {};
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now(), nonce: randomUUID() }));
  } catch (error) {
    closeSync(fd);
    removeLockFile(file);
    throw error;
  }
  closeSync(fd);
  return { release: () => removeLockFile(file) };
}

function lockPath(homeDir, swarmId) {
  if (!/^[a-z0-9_-]{1,128}$/i.test(swarmId)) throw new Error('Invalid swarm lock ID.');
  const root = path.join(homeDir, 'locks');
  mkdirSync(root, { recursive: true });
  if (!lstatSync(root).isDirectory()) throw new Error('Swarm lock directory cannot be redirected.');
  return path.join(root, `${swarmId.toLowerCase()}.lock`);
}

function busyError() {
  return Object.assign(new Error('Swarm is busy with another operation.'), { code: 'SWARM_BUSY' });
}

export function withSwarmLockSync(homeDir, swarmId, action) {
  const file = lockPath(homeDir, swarmId);
  // Synchronous callers can compose transactions on the same call stack.
  if (heldSyncLocks.has(file)) return action();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const { local, release } = tryLock(file);
    if (release) {
      heldSyncLocks.add(file);
      try { return action(); } finally {
        heldSyncLocks.delete(file);
        release();
      }
    }
    if (local || Date.now() >= deadline) throw busyError();
    Atomics.wait(sleep, 0, 0, RETRY_MS);
  }
}

export async function withSwarmLock(homeDir, swarmId, action) {
  const file = lockPath(homeDir, swarmId);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const { local, release } = tryLock(file);
    if (release) {
      try { return await action(); } finally { release(); }
    }
    if (local || Date.now() >= deadline) throw busyError();
    await delay(RETRY_MS);
  }
}
