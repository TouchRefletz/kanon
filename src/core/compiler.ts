import type { AuditPayload } from "./auditPayload.js";
import type {
  ContinuesDecl,
  Declaration,
  ImportDecl,
  LocationDecl,
  Program,
  SceneDecl,
} from "./ast.js";
import { check, type CheckedProgram, type EntityActiveFromScene, type Snapshot } from "./checker.js";
import type { Diagnostic } from "./diagnostics.js";
import type { SceneTimeInterval } from "./engine/clock.js";
import { execute, type ExecuteOptions, type RecountReport, type StepTraceEntry } from "./engine.js";
import { tokenize } from "./lexer.js";
import {
  isGlobOrDirSpecifier,
  ModuleResolutionError,
  type ModuleResolver,
  normalizeModulePath,
  type ResolvedModule,
} from "./moduleResolver.js";
import { parse } from "./parser.js";
import { hasOwn, setOwn, sha256Hex } from "./safeRecord.js";
import type { Span } from "./span.js";
import {
  type KanonStateCheckpoint,
  parseStateCheckpoint,
  StateCheckpointError,
} from "./stateCheckpoint.js";

export interface CachedParsedModule {
  source: string;
  program: Program;
  diagnostics: Diagnostic[];
}

export type ModuleParseCache = Map<string, CachedParsedModule>;

export interface CompileOptions {
  resolver?: ModuleResolver;
  finale?: boolean;
  strict?: boolean;
  explicit?: boolean;
  lint?: boolean;
  initialState?: KanonStateCheckpoint;
  auditScope?: "auto" | "scoped" | "full";
  maxAuditFacts?: number;
  recordSteps?: boolean;
  parseCache?: ModuleParseCache;
}

export interface CompileTimings {
  lexMs: number;
  parseMs: number;
  checkMs: number;
  executeMs: number;
  totalMs: number;
}

export interface CompileSummary {
  errors: number;
  warnings: number;
  scenesExecuted: number;
  inheritedScenes?: number;
}

export interface CompileResult {
  ok: boolean;
  file: string;
  diagnostics: Diagnostic[];
  summary: CompileSummary;
  timings?: CompileTimings;
  checked: CheckedProgram | null;
  snapshots: Snapshot[];
  auditPayload: AuditPayload | null;
  finalState: KanonStateCheckpoint | null;
  recountReports?: RecountReport[];
  stepTrace?: StepTraceEntry[];
  sceneIntervals?: Record<string, SceneTimeInterval>;
  sourcesByFile: Record<string, string>;
  targetStartSceneIndex: number;
}

interface ParsedModule {
  path: string;
  canonicalPath: string;
  source: string;
  program: Program;
}

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

export function compileKanon(
  source: string,
  file = "<input>",
  options?: CompileOptions,
): CompileResult {
  const diagnostics: Diagnostic[] = [];
  const sourcesByFile: Record<string, string> = {};
  setOwn(sourcesByFile, file, source);

  const makeEarlyFailure = (
    checked: CheckedProgram | null = null,
    snapshots: Snapshot[] = [],
    targetStartSceneIndex = 0,
  ): CompileResult => {
    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.filter((d) => d.severity === "warning").length;
    return {
      ok: false,
      file,
      diagnostics,
      summary: {
        errors,
        warnings,
        scenesExecuted: 0,
        ...(targetStartSceneIndex > 0 ? { inheritedScenes: targetStartSceneIndex } : {}),
      },
      checked,
      snapshots,
      auditPayload: null,
      finalState: null,
      sourcesByFile,
      targetStartSceneIndex,
    };
  };

  const parseCache = options?.parseCache;
  const resolver = options?.resolver;
  const canonicalKey = (p: string): string =>
    resolver?.canonicalize ? resolver.canonicalize(p) : normalizeModulePath(p);
  const rootCanonical = canonicalKey(file);

  const totalStart = Date.now();
  let lexMs = 0;
  let parseMs = 0;
  let rootProgram: Program;
  const cachedRoot = parseCache?.get(rootCanonical);
  if (cachedRoot && cachedRoot.source === source) {
    rootProgram = cachedRoot.program;
    diagnostics.push(...cachedRoot.diagnostics);
  } else {
    const lexStart = Date.now();
    const lexed = tokenize(source, file);
    lexMs = Date.now() - lexStart;
    diagnostics.push(...lexed.diagnostics);

    const parseStart = Date.now();
    const parsed = parse(lexed.tokens, source, file);
    parseMs = Date.now() - parseStart;
    diagnostics.push(...parsed.diagnostics);
    rootProgram = parsed.program;
    if (parseCache) {
      parseCache.set(rootCanonical, {
        source,
        program: rootProgram,
        diagnostics: [...lexed.diagnostics, ...parsed.diagnostics],
      });
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return makeEarlyFailure();
  }

  const hasImportsOrContinues = rootProgram.declarations.some(
    (d) => d.kind === "ImportDecl" || d.kind === "ContinuesDecl",
  );

  // Fast path: single-file compilation with zero module linking overhead
  if (!hasImportsOrContinues) {
    const checkStart = Date.now();
    const checkedRes = check(rootProgram, {
      ...(options?.explicit !== undefined ? { explicit: options.explicit } : {}),
      ...(options?.strict !== undefined ? { strict: options.strict } : {}),
    });
    const checkMs = Date.now() - checkStart;
    diagnostics.push(...checkedRes.diagnostics);

    if (diagnostics.some((d) => d.severity === "error")) {
      return makeEarlyFailure(checkedRes.checked, [checkedRes.checked.initialSnapshot], 0);
    }

    const execOptions: ExecuteOptions = {
      ...(options?.finale !== undefined ? { finale: options.finale } : {}),
      ...(options?.strict !== undefined ? { strict: options.strict } : {}),
      ...(options?.lint !== undefined ? { lint: options.lint } : {}),
      ...(options?.initialState !== undefined ? { initialState: options.initialState } : {}),
      ...(options?.auditScope !== undefined ? { auditScope: options.auditScope } : {}),
      ...(options?.maxAuditFacts !== undefined ? { maxAuditFacts: options.maxAuditFacts } : {}),
      ...(options?.recordSteps !== undefined ? { recordSteps: options.recordSteps } : {}),
      sourceHash: sha256Hex(normalizeNewlines(source)),
    };
    const execStart = Date.now();
    const execRes = execute(checkedRes.checked, execOptions);
    const executeMs = Date.now() - execStart;
    diagnostics.push(...execRes.diagnostics);

    const errors = diagnostics.filter((d) => d.severity === "error").length;
    const warnings = diagnostics.filter((d) => d.severity === "warning").length;

    return {
      ok: errors === 0,
      file,
      diagnostics,
      summary: {
        errors,
        warnings,
        scenesExecuted: checkedRes.checked.scenes.length,
      },
      timings: {
        lexMs,
        parseMs,
        checkMs,
        executeMs,
        totalMs: Date.now() - totalStart,
      },
      checked: checkedRes.checked,
      snapshots: execRes.snapshots,
      auditPayload: execRes.auditPayload,
      finalState: execRes.finalState,
      ...(execRes.recountReports && execRes.recountReports.length > 0
        ? { recountReports: execRes.recountReports }
        : {}),
      ...(execRes.stepTrace ? { stepTrace: execRes.stepTrace } : {}),
      ...(execRes.sceneIntervals ? { sceneIntervals: execRes.sceneIntervals } : {}),
      sourcesByFile,
      targetStartSceneIndex: 0,
    };
  }

  // Multi-file path: resolve `continues` chain and `import` bible modules
  const rootMod: ParsedModule = {
    path: file,
    canonicalPath: rootCanonical,
    source,
    program: rootProgram,
  };

  const parsedCache = new Map<string, ParsedModule>();
  parsedCache.set(rootCanonical, rootMod);
  const displayPathByCanonical = new Map<string, string>();
  displayPathByCanonical.set(rootCanonical, file);

  const registerResolvedModule = (resolved: ResolvedModule): ParsedModule => {
    const canon = resolved.canonicalPath ?? canonicalKey(resolved.path);
    const cached = parsedCache.get(canon);
    if (cached) {
      return cached;
    }

    setOwn(sourcesByFile, resolved.path, resolved.source);
    displayPathByCanonical.set(canon, resolved.path);

    let modProgram: Program;
    const extCached = parseCache?.get(canon);
    if (extCached && extCached.source === resolved.source) {
      modProgram = extCached.program;
      diagnostics.push(...extCached.diagnostics);
    } else {
      const modLexed = tokenize(resolved.source, resolved.path);
      diagnostics.push(...modLexed.diagnostics);

      const modParsed = parse(modLexed.tokens, resolved.source, resolved.path);
      diagnostics.push(...modParsed.diagnostics);
      modProgram = modParsed.program;

      if (parseCache) {
        parseCache.set(canon, {
          source: resolved.source,
          program: modProgram,
          diagnostics: [...modLexed.diagnostics, ...modParsed.diagnostics],
        });
      }
    }

    const mod: ParsedModule = {
      path: resolved.path,
      canonicalPath: canon,
      source: resolved.source,
      program: modProgram,
    };
    parsedCache.set(canon, mod);
    return mod;
  };

  const loadAndParseModule = (
    fromFile: string,
    specifier: string,
    span: Span,
  ): ParsedModule | null => {
    if (!resolver) {
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: `Cannot resolve '${specifier}' because no ModuleResolver was provided.`,
        span,
        hint: "Pass `{ resolver }` to compileKanon() or run via the `kanon` CLI.",
      });
      return null;
    }

    let resolved: ResolvedModule;
    try {
      resolved = resolver.resolve(fromFile, specifier);
    } catch (err) {
      const msg =
        err instanceof ModuleResolutionError || err instanceof Error
          ? err.message
          : String(err);
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: msg,
        span,
      });
      return null;
    }

    return registerResolvedModule(resolved);
  };

  const loadAndParseGlobModules = (
    fromFile: string,
    pattern: string,
    span: Span,
  ): ParsedModule[] => {
    if (!resolver || !resolver.resolveGlob) {
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: `Cannot resolve glob import '${pattern}' because the configured ModuleResolver does not support glob resolution.`,
        span,
        hint: "Use a resolver implementing `resolveGlob` (e.g. createFsModuleResolver or InMemoryModuleResolver).",
      });
      return [];
    }

    try {
      const resolvedList = resolver.resolveGlob(fromFile, pattern);
      return resolvedList.map(registerResolvedModule);
    } catch (err) {
      const msg =
        err instanceof ModuleResolutionError || err instanceof Error
          ? err.message
          : String(err);
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: msg,
        span,
      });
      return [];
    }
  };

  // Step A: Iteratively resolve `continues` chain (no recursion depth limit for 160+ episodes)
  // Also supports resuming from a serialized `.json` state checkpoint (`continues "./s01.kanon-state.json"`).
  const reversedChain: ParsedModule[] = [];
  const continuesVisited = new Map<string, number>();
  let loadedCheckpoint: KanonStateCheckpoint | undefined = options?.initialState;
  let loadedCheckpointSource: string | undefined;
  let currentEp: ParsedModule | null = rootMod;

  while (currentEp !== null) {
    continuesVisited.set(currentEp.canonicalPath, reversedChain.length);
    reversedChain.push(currentEp);

    const contDecls = currentEp.program.declarations.filter(
      (d): d is ContinuesDecl => d.kind === "ContinuesDecl",
    );

    if (contDecls.length > 1) {
      const first = contDecls[0]!;
      for (let i = 1; i < contDecls.length; i++) {
        const extra = contDecls[i]!;
        diagnostics.push({
          code: "DuplicateContinuesError",
          severity: "error",
          message: `Episode '${currentEp.path}' can declare at most one 'continues' directive.`,
          span: extra.span,
          related: [{ message: "First 'continues' directive is here.", span: first.span }],
          hint: "Chain episodes sequentially (ep03 continues ep02, ep02 continues ep01).",
        });
      }
    }

    if (contDecls.length === 0) break;
    const cont = contDecls[0]!;

    // Serialized checkpoint resume
    if (cont.path.toLowerCase().endsWith(".json")) {
      if (!resolver) {
        diagnostics.push({
          code: "ModuleResolveError",
          severity: "error",
          message: `Cannot resolve state checkpoint '${cont.path}' because no ModuleResolver was provided.`,
          span: cont.pathSpan,
        });
        break;
      }
      try {
        const resolved = resolver.resolve(currentEp.path, cont.path);
        const parsedCp = parseStateCheckpoint(resolved.source);
        if (!options?.initialState) {
          loadedCheckpoint = parsedCp;
          loadedCheckpointSource = resolved.source;
        }
      } catch (err) {
        const code = err instanceof StateCheckpointError ? "CheckpointLoadError" : "ModuleResolveError";
        diagnostics.push({
          code,
          severity: "error",
          message: err instanceof Error ? err.message : String(err),
          span: cont.pathSpan,
        });
      }
      break;
    }

    if (options?.initialState && currentEp === rootMod) {
      diagnostics.push({
        code: "CheckpointLoadError",
        severity: "error",
        message: `Cannot combine '--from-state' with 'continues "${cont.path}"': this would replay previous episodes on top of the checkpoint state.`,
        span: cont.pathSpan,
        hint: "Remove '--from-state' to follow the 'continues' chain, or replace 'continues' with the '.json' checkpoint path.",
      });
      break;
    }

    const prevMod = loadAndParseModule(currentEp.path, cont.path, cont.pathSpan);
    if (!prevMod) break;

    const cycleIdx = continuesVisited.get(prevMod.canonicalPath);
    if (cycleIdx !== undefined) {
      const cycleNames = [
        ...reversedChain.slice(cycleIdx).map((m) => displayPathByCanonical.get(m.canonicalPath) ?? m.canonicalPath),
        displayPathByCanonical.get(prevMod.canonicalPath) ?? prevMod.canonicalPath,
      ];
      diagnostics.push({
        code: "CyclicContinuesError",
        severity: "error",
        message: `Cyclic 'continues' chain detected: ${cycleNames.join(" -> ")}.`,
        span: cont.pathSpan,
        hint: "Episodes must form a linear acyclic chain.",
      });
      break;
    }

    currentEp = prevMod;
  }

  const continuesChain: ParsedModule[] = reversedChain.reverse();
  const episodeCanonicalPaths = new Set(continuesChain.map((m) => m.canonicalPath));

  // Step B: Resolve `import` bible modules for each episode in chronological order
  const loadedBibleCanonical = new Set<string>();
  const loadedBibleSources = new Map<string, string>();
  const mergedDecls: Declaration[] = [];
  const mergedScenes: SceneDecl[] = [];
  const ephemeralDeclIndexByName = new Map<string, number>();
  const mergeEphemeralLocations = (prev: LocationDecl, next: LocationDecl): LocationDecl => {
    const dedupIdents = (a: LocationDecl["adjacent"], b: LocationDecl["adjacent"]) => {
      const seen = new Set(a.map((x) => x.name));
      const out = [...a];
      for (const item of b) {
        if (!seen.has(item.name)) {
          seen.add(item.name);
          out.push(item);
        }
      }
      return out;
    };
    const mergedTravel = [...(prev.travel ?? [])];
    for (const edge of next.travel ?? []) {
      const idx = mergedTravel.findIndex((e) => e.target.name === edge.target.name);
      if (idx >= 0) mergedTravel[idx] = edge;
      else mergedTravel.push(edge);
    }
    return {
      ...prev,
      adjacent: dedupIdents(prev.adjacent, next.adjacent),
      adjacentSpan: prev.adjacentSpan ?? next.adjacentSpan,
      monitors: dedupIdents(prev.monitors, next.monitors),
      monitorsSpan: prev.monitorsSpan ?? next.monitorsSpan,
      ...(mergedTravel.length > 0
        ? { travel: mergedTravel, travelSpan: prev.travelSpan ?? next.travelSpan }
        : {}),
    };
  };

  const pushMergedDecl = (d: Declaration): void => {
    if (d.kind === "LocationDecl" && d.isEphemeral && !d.isExtension && !d.isDeclare) {
      const prevIdx = ephemeralDeclIndexByName.get(d.id.name);
      if (prevIdx !== undefined) {
        const prev = mergedDecls[prevIdx]!;
        if (prev.kind === "LocationDecl" && prev.isEphemeral && prev.span.file !== d.span.file) {
          // Merge ephemeral locations declared with the same name across different episodes
          // so earlier adjacent/monitors/travel edges are preserved.
          mergedDecls[prevIdx] = mergeEphemeralLocations(prev, d);
          return;
        }
      } else {
        ephemeralDeclIndexByName.set(d.id.name, mergedDecls.length);
      }
    }
    mergedDecls.push(d);
  };
  const lawActiveFromScene = new Map<string, number>();
  const entityActiveFromScene: EntityActiveFromScene = {
    characters: {},
    items: {},
    facts: {},
    personas: {},
  };
  const recordEntityActive = (decl: Declaration, epStartSceneIdx: number): void => {
    if (decl.kind === "CharacterDecl" && !hasOwn(entityActiveFromScene.characters, decl.id.name)) {
      setOwn(entityActiveFromScene.characters, decl.id.name, epStartSceneIdx);
    } else if (decl.kind === "ItemDecl" && !hasOwn(entityActiveFromScene.items, decl.id.name)) {
      setOwn(entityActiveFromScene.items, decl.id.name, epStartSceneIdx);
    } else if (decl.kind === "FactDecl" && !hasOwn(entityActiveFromScene.facts, decl.id.name)) {
      setOwn(entityActiveFromScene.facts, decl.id.name, epStartSceneIdx);
    } else if (decl.kind === "PersonaDecl" && !hasOwn(entityActiveFromScene.personas, decl.id.name)) {
      setOwn(entityActiveFromScene.personas, decl.id.name, epStartSceneIdx);
    } else if (decl.kind === "LawDecl" && !lawActiveFromScene.has(decl.id.name)) {
      lawActiveFromScene.set(decl.id.name, epStartSceneIdx);
    }
  };
  let targetStartSceneIndex = 0;

  const visitLoadedModule = (
    mod: ParsedModule,
    importDecl: ImportDecl,
    importStack: string[],
    epStartSceneIdx: number,
  ): void => {
    const cycleIdx = importStack.indexOf(mod.canonicalPath);
    if (cycleIdx !== -1) {
      const cycleNames = [...importStack.slice(cycleIdx), mod.canonicalPath].map(
        (k) => displayPathByCanonical.get(k) ?? k,
      );
      diagnostics.push({
        code: "CyclicImportError",
        severity: "error",
        message: `Cyclic import detected: ${cycleNames.join(" -> ")}.`,
        span: importDecl.pathSpan,
        hint: "Break the cycle by extracting shared declarations into a separate bible module.",
      });
      return;
    }

    if (episodeCanonicalPaths.has(mod.canonicalPath)) {
      const cycleNames = [...importStack, mod.canonicalPath].map(
        (k) => displayPathByCanonical.get(k) ?? k,
      );
      diagnostics.push({
        code: "CyclicContinuesError",
        severity: "error",
        message: `Cannot 'import' episode '${mod.path}' from the active 'continues' chain (${cycleNames.join(" -> ")}).`,
        span: importDecl.pathSpan,
        hint: "Use `continues \"...\"` for episode sequencing and `import \"...\"` only for reusable bible modules without scenes.",
      });
      return;
    }

    if (loadedBibleCanonical.has(mod.canonicalPath)) {
      // Diamond import / shared bible deduplication
      return;
    }

    for (const d of mod.program.declarations) {
      if (d.kind === "SceneDecl" || d.kind === "ContinuesDecl") {
        diagnostics.push({
          code: "ImportSceneError",
          severity: "error",
          message: `Imported module '${mod.path}' cannot contain '${d.kind === "SceneDecl" ? "scene" : "continues"}' declarations.`,
          span: d.kind === "SceneDecl" ? d.nameSpan : d.span,
          hint: 'Use `continues "..."` to inherit state from an episode with scenes.',
        });
      }
    }

    importStack.push(mod.canonicalPath);
    for (const d of mod.program.declarations) {
      if (d.kind === "ImportDecl") {
        visitImport(mod, d, importStack, epStartSceneIdx);
      }
    }
    importStack.pop();

    loadedBibleCanonical.add(mod.canonicalPath);
    loadedBibleSources.set(mod.canonicalPath, mod.source);
    for (const d of mod.program.declarations) {
      if (d.kind === "ImportDecl" || d.kind === "ContinuesDecl" || d.kind === "SceneDecl") {
        continue;
      }
      recordEntityActive(d, epStartSceneIdx);
      pushMergedDecl(d);
    }
  };

  const visitImport = (
    fromMod: ParsedModule,
    importDecl: ImportDecl,
    importStack: string[],
    epStartSceneIdx: number,
  ): void => {
    if (isGlobOrDirSpecifier(importDecl.path)) {
      const mods = loadAndParseGlobModules(fromMod.path, importDecl.path, importDecl.pathSpan);
      for (const mod of mods) {
        visitLoadedModule(mod, importDecl, importStack, epStartSceneIdx);
      }
      return;
    }

    const mod = loadAndParseModule(fromMod.path, importDecl.path, importDecl.pathSpan);
    if (!mod) return;
    visitLoadedModule(mod, importDecl, importStack, epStartSceneIdx);
  };

  for (let i = 0; i < continuesChain.length; i++) {
    const ep = continuesChain[i]!;
    const epStartSceneIdx = mergedScenes.length;
    if (i === continuesChain.length - 1) {
      targetStartSceneIndex = epStartSceneIdx;
    }

    const importStack = [ep.canonicalPath];
    for (const d of ep.program.declarations) {
      if (d.kind === "ImportDecl") {
        visitImport(ep, d, importStack, epStartSceneIdx);
      }
    }

    for (const d of ep.program.declarations) {
      if (d.kind === "ImportDecl" || d.kind === "ContinuesDecl") {
        continue;
      }
      if (d.kind === "SceneDecl") {
        mergedScenes.push(d);
        continue;
      }
      recordEntityActive(d, epStartSceneIdx);
      pushMergedDecl(d);
    }
  }

  if (diagnostics.some((d) => d.severity === "error")) {
    return makeEarlyFailure(null, [], targetStartSceneIndex);
  }

  const mergedProgram: Program = {
    file,
    declarations: [...mergedDecls, ...mergedScenes],
  };

  const checkStartMulti = Date.now();
  const checkedRes = check(mergedProgram, {
    ...(options?.explicit !== undefined ? { explicit: options.explicit } : {}),
    ...(options?.strict !== undefined ? { strict: options.strict } : {}),
    targetStartSceneIndex,
    targetFile: file,
  });
  const checkMsMulti = Date.now() - checkStartMulti;
  diagnostics.push(...checkedRes.diagnostics);

  if (diagnostics.some((d) => d.severity === "error")) {
    return makeEarlyFailure(
      checkedRes.checked,
      [checkedRes.checked.initialSnapshot],
      targetStartSceneIndex,
    );
  }

  // Only activate hoisting isolation when episodes actually introduce entities after scene 0
  const hasLateEntities =
    Object.values(entityActiveFromScene.characters).some((s) => s > 0) ||
    Object.values(entityActiveFromScene.items).some((s) => s > 0) ||
    Object.values(entityActiveFromScene.facts).some((s) => s > 0) ||
    Object.values(entityActiveFromScene.personas).some((s) => s > 0);
  if (hasLateEntities) {
    checkedRes.checked.entityActiveFromScene = entityActiveFromScene;
  }

  const hashParts: string[] = continuesChain.map(
    (m) => `${m.canonicalPath}\0${normalizeNewlines(m.source)}`,
  );
  const sortedBibleKeys = [...loadedBibleSources.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const key of sortedBibleKeys) {
    hashParts.push(`${key}\0${normalizeNewlines(loadedBibleSources.get(key)!)}`);
  }
  if (loadedCheckpointSource !== undefined) {
    hashParts.push(`checkpoint\0${normalizeNewlines(loadedCheckpointSource)}`);
  } else if (options?.initialState) {
    hashParts.push(`checkpointHash\0${options.initialState.sourceHash}`);
  }

  const execStartMulti = Date.now();
  const execRes = execute(checkedRes.checked, {
    targetStartSceneIndex,
    lawActiveFromScene,
    ...(options?.finale !== undefined ? { finale: options.finale } : {}),
    ...(options?.strict !== undefined ? { strict: options.strict } : {}),
    ...(options?.lint !== undefined ? { lint: options.lint } : {}),
    ...(loadedCheckpoint !== undefined ? { initialState: loadedCheckpoint } : {}),
    ...(options?.auditScope !== undefined ? { auditScope: options.auditScope } : {}),
    ...(options?.maxAuditFacts !== undefined ? { maxAuditFacts: options.maxAuditFacts } : {}),
    ...(options?.recordSteps !== undefined ? { recordSteps: options.recordSteps } : {}),
    sourceHash: sha256Hex(hashParts.join("\0")),
  });
  const executeMsMulti = Date.now() - execStartMulti;
  diagnostics.push(...execRes.diagnostics);

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;
  const scenesExecuted = checkedRes.checked.scenes.length - targetStartSceneIndex;

  return {
    ok: errors === 0,
    file,
    diagnostics,
    summary: {
      errors,
      warnings,
      scenesExecuted,
      ...(targetStartSceneIndex > 0 ? { inheritedScenes: targetStartSceneIndex } : {}),
    },
    timings: {
      lexMs,
      parseMs,
      checkMs: checkMsMulti,
      executeMs: executeMsMulti,
      totalMs: Date.now() - totalStart,
    },
    checked: checkedRes.checked,
    snapshots: execRes.snapshots,
    auditPayload: execRes.auditPayload,
    finalState: execRes.finalState,
    ...(execRes.recountReports && execRes.recountReports.length > 0
      ? { recountReports: execRes.recountReports }
      : {}),
    ...(execRes.stepTrace ? { stepTrace: execRes.stepTrace } : {}),
    ...(execRes.sceneIntervals ? { sceneIntervals: execRes.sceneIntervals } : {}),
    sourcesByFile,
    targetStartSceneIndex,
  };
}

export * from "./version.js";
export * from "./span.js";
export * from "./types.js";
export * from "./diagnostics.js";
export * from "./canonicalJson.js";
export * from "./auditPayload.js";
export * from "./auditCage.js";
export * from "./lockfile.js";
export * from "./auditRunner.js";
export * from "./moduleResolver.js";
export * from "./projectConfig.js";
export * from "./stateCheckpoint.js";
export * from "./sourceParser.js";
export * from "./verifySource.js";
export * from "./fountainExport.js";
export * from "./storyboard.js";
export * from "./animatic.js";
export * from "./graphExport.js";
export * from "./formatter.js";
export * from "./lspService.js";
export type { ExecuteOptions, RecountContradiction, RecountReport, StepTraceEntry } from "./engine.js";
export type { SceneTimeInterval } from "./engine/clock.js";
export { BUILTIN_LAWS, isBuiltInLaw } from "./checker.js";
export type {
  Snapshot,
  CheckedProgram,
  EntityActiveFromScene,
  CharacterMeta,
  ItemMeta,
  ItemSchema,
  PersonaMeta,
  TraitInfo,
  PredInfo,
  FactInfo,
  LawInfo,
  BuiltInLawMeta,
} from "./checker.js";
export type { LawScope } from "./ast.js";
