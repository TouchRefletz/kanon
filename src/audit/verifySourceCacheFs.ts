import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  createEmptyVerifySourceCache,
  parseVerifySourceCache,
  serializeVerifySourceCache,
  type VerifySourceCacheFile,
} from "../core/verifySource.js";

export function resolveVerifySourceCachePath(
  scriptPath: string,
  explicitPath?: string,
): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  const abs = resolve(scriptPath);
  const dir = dirname(abs);
  const base = basename(abs);
  const stem = base.toLowerCase().endsWith(".kn") ? base.slice(0, -3) : base;
  return join(dir, `${stem}.verify-source.lock`);
}

export function readVerifySourceCacheFromDisk(cachePath: string): VerifySourceCacheFile {
  if (!existsSync(cachePath)) {
    return createEmptyVerifySourceCache();
  }
  const raw = readFileSync(cachePath, "utf8");
  return parseVerifySourceCache(raw);
}

export function writeVerifySourceCacheToDisk(
  cachePath: string,
  cache: VerifySourceCacheFile,
): void {
  const dir = dirname(cachePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, serializeVerifySourceCache(cache), "utf8");
    renameSync(tmpPath, cachePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
