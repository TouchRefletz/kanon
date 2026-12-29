import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { matchGlobPattern, normalizeModulePath } from "../core/moduleResolver.js";
import { type KanonProjectConfig, parseProjectConfig } from "../core/projectConfig.js";

export interface DiscoveredProjectConfig {
  configPath: string;
  rootDir: string;
  config: KanonProjectConfig;
}

export function findProjectConfig(startDir: string): DiscoveredProjectConfig | null {
  let dir = resolve(startDir);
  if (existsSync(dir)) {
    try {
      if (statSync(dir).isFile()) dir = dirname(dir);
    } catch {
      // ignore stat errors
    }
  }

  while (true) {
    const candidate = join(dir, "kanon.json");
    if (existsSync(candidate)) {
      const raw = readFileSync(candidate, "utf8");
      const config = parseProjectConfig(raw, candidate);
      return {
        configPath: candidate,
        rootDir: dir,
        config,
      };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function walkKnFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkKnFiles(full, out);
    } else if (entry.isFile() && /\.(kn|knh)$/i.test(entry.name)) {
      out.push(full);
    }
  }
}

export function expandProjectGlobs(
  rootDir: string,
  patterns: readonly string[],
): string[] {
  const absRoot = resolve(rootDir);
  const allFiles: string[] = [];
  walkKnFiles(absRoot, allFiles);

  const matched = new Set<string>();
  const result: string[] = [];

  for (const rawPattern of patterns) {
    const pat = normalizeModulePath(rawPattern.endsWith("/") ? `${rawPattern}*.kn` : rawPattern);
    const matchesForPattern: string[] = [];

    for (const fileAbs of allFiles) {
      const rel = normalizeModulePath(relative(absRoot, fileAbs));
      if (matchGlobPattern(pat, rel)) {
        matchesForPattern.push(fileAbs);
      }
    }

    matchesForPattern.sort((a, b) => {
      const na = normalizeModulePath(a);
      const nb = normalizeModulePath(b);
      return na < nb ? -1 : na > nb ? 1 : 0;
    });

    for (const f of matchesForPattern) {
      const key = normalizeModulePath(f);
      if (!matched.has(key)) {
        matched.add(key);
        result.push(f);
      }
    }
  }

  return result;
}
