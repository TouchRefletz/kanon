import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  ModuleResolutionError,
  type ModuleResolver,
  type ResolvedModule,
} from "../core/moduleResolver.js";

function toCanonical(absPath: string): string {
  let real = resolve(absPath);
  if (existsSync(absPath)) {
    try {
      real = realpathSync.native(absPath);
    } catch {
      real = resolve(absPath);
    }
  }
  const slashed = real.replace(/\\/g, "/");
  if (process.platform === "win32") {
    return slashed.toLowerCase();
  }
  return slashed.replace(/^([A-Z]):\//, (_m, drive: string) => `${drive.toLowerCase()}:/`);
}

function toDisplayPath(absPath: string, cwd: string): string {
  const rel = relative(cwd, absPath).replace(/\\/g, "/");
  if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }
  return absPath.replace(/\\/g, "/");
}

export function createFsModuleResolver(cwd = process.cwd()): ModuleResolver {
  return {
    canonicalize(file: string): string {
      return toCanonical(resolve(cwd, file));
    },
    resolve(fromFile: string, specifier: string): ResolvedModule {
      const baseDir = dirname(resolve(cwd, fromFile));
      const targetAbs = resolve(baseDir, specifier);
      try {
        const source = readFileSync(targetAbs, "utf8");
        return {
          path: toDisplayPath(targetAbs, cwd),
          canonicalPath: toCanonical(targetAbs),
          source,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ModuleResolutionError(
          specifier,
          fromFile,
          `Could not resolve '${specifier}' from '${fromFile}': ${msg}`,
        );
      }
    },
  };
}
