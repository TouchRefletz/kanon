export class ModuleResolutionError extends Error {
  readonly specifier: string;
  readonly fromFile: string;

  constructor(specifier: string, fromFile: string, message?: string) {
    super(message ?? `Could not resolve module '${specifier}' from '${fromFile}'.`);
    this.name = "ModuleResolutionError";
    this.specifier = specifier;
    this.fromFile = fromFile;
  }
}

export interface ResolvedModule {
  /** Display / span file path shown in diagnostics. */
  path: string;
  /** Canonical deduplication key (defaults to normalizeModulePath(path)). */
  canonicalPath?: string;
  source: string;
}

export interface ModuleResolver {
  resolve(fromFile: string, specifier: string): ResolvedModule;
  canonicalize?(file: string): string;
}

const WINDOWS_DRIVE_RE = /^([A-Za-z]):\//;

/**
 * Pure POSIX-style path normalizer (no node:path imports).
 * Lowercases Windows drive letters (e.g. `C:/...` -> `c:/...`) so paths
 * deduplicate reliably across platforms.
 */
export function normalizeModulePath(rawPath: string): string {
  const slashed = rawPath.replace(/\\/g, "/");

  let prefix = "";
  let rest = slashed;
  const driveMatch = WINDOWS_DRIVE_RE.exec(slashed);
  if (driveMatch) {
    prefix = `${driveMatch[1]!.toLowerCase()}:/`;
    rest = slashed.slice(3);
  } else if (slashed.startsWith("//")) {
    prefix = "//";
    rest = slashed.slice(2);
  } else if (slashed.startsWith("/")) {
    prefix = "/";
    rest = slashed.slice(1);
  }

  const parts = rest.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (prefix === "") {
        resolved.push("..");
      }
      continue;
    }
    resolved.push(part);
  }

  return `${prefix}${resolved.join("/")}`;
}

/**
 * Resolves `specifier` relative to `fromFile` using pure string operations.
 */
export function resolveRelativeModulePath(fromFile: string, specifier: string): string {
  const slashedSpec = specifier.replace(/\\/g, "/");
  if (slashedSpec.startsWith("/") || WINDOWS_DRIVE_RE.test(slashedSpec)) {
    return normalizeModulePath(slashedSpec);
  }
  const normalizedFrom = normalizeModulePath(fromFile);
  const lastSlash = normalizedFrom.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : lastSlash === 0 ? "/" : normalizedFrom.slice(0, lastSlash);
  const joined =
    dir === "/" ? `/${slashedSpec}` : dir ? `${dir}/${slashedSpec}` : slashedSpec;
  return normalizeModulePath(joined);
}

/**
 * Pure in-memory module resolver for unit tests and browser environments.
 */
export class InMemoryModuleResolver implements ModuleResolver {
  private readonly files = new Map<string, { path: string; source: string }>();

  constructor(files: Readonly<Record<string, string>> | ReadonlyMap<string, string>) {
    if (files instanceof Map) {
      for (const [k, v] of files.entries()) {
        const key = normalizeModulePath(k);
        this.files.set(key, { path: k.replace(/\\/g, "/"), source: v });
      }
    } else {
      for (const [k, v] of Object.entries(files)) {
        const key = normalizeModulePath(k);
        this.files.set(key, { path: k.replace(/\\/g, "/"), source: v });
      }
    }
  }

  canonicalize(file: string): string {
    return normalizeModulePath(file);
  }

  resolve(fromFile: string, specifier: string): ResolvedModule {
    const relKey = resolveRelativeModulePath(fromFile, specifier);
    let entry = this.files.get(relKey);
    let matchedKey = relKey;

    const slashedSpec = specifier.replace(/\\/g, "/");
    if (!entry && !slashedSpec.startsWith("./") && !slashedSpec.startsWith("../")) {
      const directKey = normalizeModulePath(slashedSpec);
      entry = this.files.get(directKey);
      matchedKey = directKey;
    }

    if (!entry) {
      throw new ModuleResolutionError(
        specifier,
        fromFile,
        `Module '${specifier}' not found (resolved '${relKey}' from '${fromFile}').`,
      );
    }

    return {
      path: entry.path,
      canonicalPath: matchedKey,
      source: entry.source,
    };
  }
}
