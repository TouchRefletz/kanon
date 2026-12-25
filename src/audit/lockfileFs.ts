import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  createEmptyLockfile,
  type KanonLockfile,
  parseLockfile,
  serializeLockfile,
} from "../core/lockfile.js";

export type LockfileMode = "auto" | "per-file" | "legacy";

function perFileLockPath(scriptPath: string): string {
  const abs = resolve(scriptPath);
  const dir = dirname(abs);
  const base = basename(abs);
  const stem = base.toLowerCase().endsWith(".kn") ? base.slice(0, -3) : base;
  return join(dir, `${stem}.kanon.lock`);
}

function legacyLockPath(scriptPath: string): string {
  return join(dirname(resolve(scriptPath)), "kanon.lock");
}

export function resolveLockfilePath(
  scriptPath: string,
  explicitPath?: string,
  mode: LockfileMode = "auto",
): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  const perFile = perFileLockPath(scriptPath);
  const legacy = legacyLockPath(scriptPath);
  if (mode === "legacy") return legacy;
  if (mode === "per-file") return perFile;
  // "auto": prefer existing per-file lock, fall back to existing legacy kanon.lock, else default to per-file
  if (existsSync(perFile)) return perFile;
  if (existsSync(legacy)) return legacy;
  return perFile;
}

export function resolveEpisodeLockfileForReport(scriptPath: string): {
  lockPath: string | null;
  isLegacyShared: boolean;
} {
  const perFile = perFileLockPath(scriptPath);
  if (existsSync(perFile)) {
    return { lockPath: perFile, isLegacyShared: false };
  }
  const legacy = legacyLockPath(scriptPath);
  if (existsSync(legacy)) {
    return { lockPath: legacy, isLegacyShared: true };
  }
  return { lockPath: null, isLegacyShared: false };
}

export function readLockfileFromDisk(lockPath: string): KanonLockfile {
  if (!existsSync(lockPath)) {
    return createEmptyLockfile();
  }
  const raw = readFileSync(lockPath, "utf8");
  return parseLockfile(raw);
}

export function writeLockfileToDisk(lockPath: string, lock: KanonLockfile): void {
  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${lockPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, serializeLockfile(lock), "utf8");
    renameSync(tmpPath, lockPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
