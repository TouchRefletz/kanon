export interface KanonProjectConfig {
  name?: string;
  bible?: string[];
  episodes?: string[];
  strict?: boolean;
  explicit?: boolean;
  finale?: boolean;
}

export class ProjectConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectConfigError";
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string[] | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (!Array.isArray(val) || !val.every((x) => typeof x === "string" && x.trim().length > 0)) {
    throw new ProjectConfigError(`${label}: '${key}' must be an array of non-empty strings.`);
  }
  return val.map((x) => x.trim());
}

function readOptionalBool(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): boolean | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new ProjectConfigError(`${label}: '${key}' must be a boolean.`);
  }
  return val;
}

export function parseProjectConfig(
  rawJson: string,
  configPath = "kanon.json",
): KanonProjectConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProjectConfigError(`${configPath}: invalid JSON (${msg}).`);
  }

  if (!isPlainObject(parsed)) {
    throw new ProjectConfigError(`${configPath}: expected a JSON object at top level.`);
  }

  const out: KanonProjectConfig = {};

  if ("name" in parsed && parsed.name !== undefined) {
    if (typeof parsed.name !== "string" || parsed.name.trim().length === 0) {
      throw new ProjectConfigError(`${configPath}: 'name' must be a non-empty string.`);
    }
    out.name = parsed.name.trim();
  }

  const bible = readStringArray(parsed, "bible", configPath);
  if (bible !== undefined) out.bible = bible;

  const episodes = readStringArray(parsed, "episodes", configPath);
  if (episodes !== undefined) out.episodes = episodes;

  const strict = readOptionalBool(parsed, "strict", configPath);
  if (strict !== undefined) out.strict = strict;

  const explicit = readOptionalBool(parsed, "explicit", configPath);
  if (explicit !== undefined) out.explicit = explicit;

  const finale = readOptionalBool(parsed, "finale", configPath);
  if (finale !== undefined) out.finale = finale;

  return out;
}
