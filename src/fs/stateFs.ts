import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type KanonStateCheckpoint,
  parseStateCheckpoint,
  serializeStateCheckpoint,
  StateCheckpointError,
} from "../core/stateCheckpoint.js";

export function readStateCheckpointFromDisk(filePath: string): KanonStateCheckpoint {
  const abs = resolve(filePath);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new StateCheckpointError(`Failed to read state checkpoint '${filePath}': ${msg}`);
  }
  return parseStateCheckpoint(raw);
}

export function writeStateCheckpointToDisk(filePath: string, cp: KanonStateCheckpoint): void {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, serializeStateCheckpoint(cp), "utf8");
    renameSync(tmp, abs);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
