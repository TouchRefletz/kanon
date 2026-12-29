import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  matchGlobPattern,
  ModuleResolutionError,
  type ModuleResolver,
  normalizeModulePath,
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

function walkFilesRecursive(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFilesRecursive(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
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
    resolveGlob(fromFile: string, pattern: string): ResolvedModule[] {
      const baseDir = dirname(resolve(cwd, fromFile));
      const slashed = pattern.replace(/\\/g, "/");
      const expanded = slashed.endsWith("/") ? `${slashed}*.kn` : slashed;
      const absPattern = normalizeModulePath(resolve(baseDir, expanded));

      // Find static directory prefix before the first wildcard
      const wildcardIdx = expanded.search(/[*?]/);
      const prefixRel =
        wildcardIdx === -1
          ? expanded
          : expanded.slice(0, expanded.lastIndexOf("/", wildcardIdx) + 1);
      const searchDir = resolve(baseDir, prefixRel || ".");

      const candidates: string[] = [];
      if (existsSync(searchDir)) {
        const st = statSync(searchDir);
        if (st.isFile()) {
          candidates.push(searchDir);
        } else {
          const recursive = expanded.includes("**");
          if (recursive) {
            walkFilesRecursive(searchDir, candidates);
          } else {
            for (const entry of readdirSync(searchDir, { withFileTypes: true })) {
              if (entry.isFile()) {
                candidates.push(join(searchDir, entry.name));
              }
            }
          }
        }
      }

      const matches: ResolvedModule[] = [];
      for (const fileAbs of candidates) {
        const normAbs = normalizeModulePath(fileAbs);
        if (matchGlobPattern(absPattern, normAbs)) {
          const source = readFileSync(fileAbs, "utf8");
          matches.push({
            path: toDisplayPath(fileAbs, cwd),
            canonicalPath: toCanonical(fileAbs),
            source,
          });
        }
      }

      matches.sort((a, b) => {
        const ka = a.canonicalPath ?? normalizeModulePath(a.path);
        const kb = b.canonicalPath ?? normalizeModulePath(b.path);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });

      if (matches.length === 0) {
        throw new ModuleResolutionError(
          pattern,
          fromFile,
          `Glob pattern '${pattern}' matched no files from '${fromFile}'.`,
        );
      }

      return matches;
    },
  };
}
