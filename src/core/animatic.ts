import type { SceneDecl } from "./ast.js";
import { canonicalStringify } from "./canonicalJson.js";
import type { CompileResult } from "./compiler.js";
import {
  buildStoryboard,
  type KanonStoryboard,
  type StoryboardCharacterInFrame,
  type StoryboardOptions,
  type StoryboardPanel,
  type StoryboardPropInFrame,
} from "./storyboard.js";
import { KANON_VERSION } from "./version.js";

export const ANIMATIC_SCHEMA_VERSION = "kanon.animatic.v1" as const;

export type AnimaticCameraPreset =
  | "static"
  | "zoom_in"
  | "zoom_out"
  | "pan_lr"
  | "pan_rl"
  | "split"
  | "shake";

export type AnimaticTransition = "cut" | "fade" | "dissolve" | "flash" | "glitch";

export interface AnimaticCameraMotion {
  preset: AnimaticCameraPreset;
  startScale: number;
  endScale: number;
  startX: number;
  endX: number;
  startY: number;
  endY: number;
}

export type AnimaticAudioCue =
  | {
      kind: "dialogue";
      speakerId: string;
      spokenAs: string;
      text: string;
      through?: string;
      pitchHint: number;
    }
  | {
      kind: "sfx_hint";
      cue: string;
    };

export interface AnimaticShot {
  shotIndex: number;
  panelId: string;
  sceneName: string;
  timeline: SceneDecl["timeline"];
  startMs: number;
  endMs: number;
  durationMs: number;
  shotType: string;
  location: string | null;
  focus: string | null;
  camera: AnimaticCameraMotion;
  transitionIn: AnimaticTransition;
  subtitle: string;
  speaker?: string;
  directorNote?: string;
  audioCue?: AnimaticAudioCue;
  presentCharacters: StoryboardCharacterInFrame[];
  backgroundCharacters?: StoryboardCharacterInFrame[];
  propsInScene: StoryboardPropInFrame[];
  adjacentLocations: string[];
  continuityTags: string[];
  promptBrief: string;
}

export interface AnimaticSceneSummary {
  name: string;
  timeline: SceneDecl["timeline"];
  startMs: number;
  endMs: number;
  shotCount: number;
  timeLabel?: string;
}

export interface KanonAnimatic {
  schemaVersion: typeof ANIMATIC_SCHEMA_VERSION;
  version: string;
  title: string;
  file: string;
  fps: number;
  wpm: number;
  totalDurationMs: number;
  totalShots: number;
  scenes: AnimaticSceneSummary[];
  shots: AnimaticShot[];
}

export interface AnimaticOptions extends StoryboardOptions {
  /** Frame rate metadata (default 24). */
  fps?: number;
  /** Words-per-minute dialogue pacing (default 150). */
  wpm?: number;
}

export interface AnimaticShotPatch {
  panelId: string;
  durationMs?: number;
  camera?: AnimaticCameraPreset;
  transitionIn?: AnimaticTransition;
  subtitle?: string;
  directorNote?: string;
}

export interface AnimaticPatch {
  shots: AnimaticShotPatch[];
}

export class AnimaticPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnimaticPatchError";
  }
}

const VALID_CAMERAS = new Set<AnimaticCameraPreset>([
  "static",
  "zoom_in",
  "zoom_out",
  "pan_lr",
  "pan_rl",
  "split",
  "shake",
]);

const VALID_TRANSITIONS = new Set<AnimaticTransition>([
  "cut",
  "fade",
  "dissolve",
  "flash",
  "glitch",
]);

function countWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).length;
}

function stablePitchHint(speakerId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < speakerId.length; i++) {
    hash ^= speakerId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const normalized = (hash >>> 0) / 0xffffffff;
  return Number((0.85 + normalized * 0.4).toFixed(2));
}

function cameraPresetToMotion(preset: AnimaticCameraPreset): AnimaticCameraMotion {
  switch (preset) {
    case "zoom_in":
      return { preset, startScale: 1.0, endScale: 1.12, startX: 0, endX: 0, startY: 0, endY: 0 };
    case "zoom_out":
      return { preset, startScale: 1.12, endScale: 1.0, startX: 0, endX: 0, startY: 0, endY: 0 };
    case "pan_lr":
      return { preset, startScale: 1.06, endScale: 1.06, startX: -14, endX: 14, startY: 0, endY: 0 };
    case "pan_rl":
      return { preset, startScale: 1.06, endScale: 1.06, startX: 14, endX: -14, startY: 0, endY: 0 };
    case "split":
      return { preset, startScale: 1.03, endScale: 1.03, startX: 0, endX: 0, startY: 0, endY: 0 };
    case "shake":
      return { preset, startScale: 1.04, endScale: 1.08, startX: 0, endX: 0, startY: 0, endY: 0 };
    case "static":
    default:
      return { preset: "static", startScale: 1.0, endScale: 1.0, startX: 0, endX: 0, startY: 0, endY: 0 };
  }
}

function inferCameraPreset(panel: StoryboardPanel): AnimaticCameraPreset {
  if (panel.shotType === "SPLIT_SCREEN") return "split";
  if (panel.shotType === "ESTABLISHING") return "zoom_out";
  if (panel.shotType === "WIDE") return "pan_lr";
  if (panel.shotType === "REVEAL" || panel.shotType === "INSERT" || panel.shotType === "CLOSE_UP") {
    return "zoom_in";
  }
  if (panel.stmtKind === "DestroyStmt") return "shake";
  if (panel.shotType === "OVER_THE_SHOULDER") return "pan_rl";
  return "static";
}

function inferTransition(
  panel: StoryboardPanel,
  timeline: SceneDecl["timeline"],
  isFirstShotOfScene: boolean,
): AnimaticTransition {
  if (timeline === "recount" && isFirstShotOfScene) return "glitch";
  if ((timeline === "flashback" || timeline === "flashforward") && isFirstShotOfScene) {
    return "dissolve";
  }
  if (
    panel.stmtKind === "AssumeStmt" ||
    panel.stmtKind === "UnmaskStmt" ||
    panel.stmtKind === "RewindStmt"
  ) {
    return "flash";
  }
  if (isFirstShotOfScene) return "fade";
  return "cut";
}

function computeShotDurationMs(panel: StoryboardPanel, wpm: number): number {
  const safeWpm = Math.max(60, Math.min(360, wpm));
  if (panel.dialogue) {
    const words = countWords(panel.dialogue.text);
    return Math.max(1400, Math.round((words / safeWpm) * 60000) + 450);
  }
  if (panel.actionText) {
    const words = countWords(panel.actionText);
    return Math.max(1600, Math.min(4500, 1400 + words * 180));
  }
  switch (panel.stmtKind) {
    case "Establishing":
      return 2200;
    case "MoveStmt":
      return panel.continuityTags.includes("STAGING_GROUP") ? 2600 : 2000;
    case "TransferStmt":
    case "DestroyStmt":
    case "AssumeStmt":
    case "UnmaskStmt":
      return 1800;
    default:
      return 2000;
  }
}

function computeAudioCue(panel: StoryboardPanel): AnimaticAudioCue | undefined {
  if (panel.dialogue) {
    return {
      kind: "dialogue",
      speakerId: panel.dialogue.speakerId,
      spokenAs: panel.dialogue.spokenAs,
      text: panel.dialogue.text,
      ...(panel.dialogue.through ? { through: panel.dialogue.through } : {}),
      pitchHint: stablePitchHint(panel.dialogue.speakerId),
    };
  }
  switch (panel.stmtKind) {
    case "MoveStmt":
      return { kind: "sfx_hint", cue: "footsteps" };
    case "TransferStmt":
    case "ObserveStmt":
      return { kind: "sfx_hint", cue: "prop_interaction" };
    case "DestroyStmt":
      return { kind: "sfx_hint", cue: "impact_crash" };
    case "AssumeStmt":
    case "UnmaskStmt":
    case "RewindStmt":
      return { kind: "sfx_hint", cue: "reveal_sting" };
    case "BroadcastStmt":
      return { kind: "sfx_hint", cue: "radio_static" };
    default:
      return undefined;
  }
}

function buildSubtitle(panel: StoryboardPanel): string {
  if (panel.dialogue) {
    const via = panel.dialogue.through ? ` [${panel.dialogue.through}]` : "";
    return `${panel.dialogue.spokenAs}${via}: "${panel.dialogue.text}"`;
  }
  if (panel.actionText) return panel.actionText;
  if (panel.epistemicCue) return `[${panel.epistemicCue}]`;
  if (panel.stmtKind === "Establishing") {
    return panel.location ? `[INT./EXT. ${panel.location}]` : `[${panel.sceneName}]`;
  }
  return `[${panel.stmtKind.replace(/Stmt$/, "")}]`;
}

function recalculateTimeline(animatic: KanonAnimatic): KanonAnimatic {
  let cursor = 0;
  const shots: AnimaticShot[] = animatic.shots.map((s, idx) => {
    const startMs = cursor;
    const endMs = startMs + s.durationMs;
    cursor = endMs;
    return { ...s, shotIndex: idx, startMs, endMs };
  });

  const sceneByName = new Map<string, AnimaticSceneSummary>();
  const origSceneMeta = new Map(animatic.scenes.map((sc) => [sc.name, sc]));
  const orderedScenes: AnimaticSceneSummary[] = [];

  for (const s of shots) {
    let sc = sceneByName.get(s.sceneName);
    if (!sc) {
      const orig = origSceneMeta.get(s.sceneName);
      sc = {
        name: s.sceneName,
        timeline: s.timeline,
        startMs: s.startMs,
        endMs: s.endMs,
        shotCount: 0,
        ...(orig?.timeLabel ? { timeLabel: orig.timeLabel } : {}),
      };
      sceneByName.set(s.sceneName, sc);
      orderedScenes.push(sc);
    }
    sc.endMs = s.endMs;
    sc.shotCount += 1;
  }

  return {
    ...animatic,
    totalDurationMs: cursor,
    totalShots: shots.length,
    scenes: orderedScenes,
    shots,
  };
}

export function buildAnimatic(
  input: CompileResult | KanonStoryboard,
  options?: AnimaticOptions,
): KanonAnimatic {
  const board: KanonStoryboard =
    "diagnostics" in input ? buildStoryboard(input, options) : input;
  const fps =
    options?.fps !== undefined && Number.isFinite(options.fps) && options.fps > 0
      ? Math.round(options.fps)
      : 24;
  const wpm =
    options?.wpm !== undefined && Number.isFinite(options.wpm) && options.wpm > 0
      ? Math.round(options.wpm)
      : 150;

  const shots: AnimaticShot[] = [];
  const scenes: AnimaticSceneSummary[] = [];
  let cursorMs = 0;

  for (const scene of board.scenes) {
    const sceneStartMs = cursorMs;
    for (let i = 0; i < scene.panels.length; i++) {
      const p = scene.panels[i]!;
      const durationMs = computeShotDurationMs(p, wpm);
      const startMs = cursorMs;
      const endMs = startMs + durationMs;
      cursorMs = endMs;
      const audioCue = computeAudioCue(p);
      shots.push({
        shotIndex: shots.length,
        panelId: p.panelId,
        sceneName: scene.name,
        timeline: scene.timeline,
        startMs,
        endMs,
        durationMs,
        shotType: p.shotType,
        location: p.location,
        focus: p.focus,
        camera: cameraPresetToMotion(inferCameraPreset(p)),
        transitionIn: inferTransition(p, scene.timeline, i === 0),
        subtitle: buildSubtitle(p),
        ...(p.dialogue ? { speaker: p.dialogue.spokenAs } : {}),
        ...(p.directorNote !== undefined ? { directorNote: p.directorNote } : {}),
        ...(audioCue ? { audioCue } : {}),
        presentCharacters: p.presentCharacters,
        ...(p.backgroundCharacters ? { backgroundCharacters: p.backgroundCharacters } : {}),
        propsInScene: p.propsInScene,
        adjacentLocations: p.adjacentLocations,
        continuityTags: p.continuityTags,
        promptBrief: p.promptBrief,
      });
    }
    scenes.push({
      name: scene.name,
      timeline: scene.timeline,
      startMs: sceneStartMs,
      endMs: cursorMs,
      shotCount: scene.panels.length,
      ...(scene.timeLabel ? { timeLabel: scene.timeLabel } : {}),
    });
  }

  return {
    schemaVersion: ANIMATIC_SCHEMA_VERSION,
    version: KANON_VERSION,
    title: board.title,
    file: board.file,
    fps,
    wpm,
    totalDurationMs: cursorMs,
    totalShots: shots.length,
    scenes,
    shots,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function parseAnimaticPatch(rawJson: string): AnimaticPatch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new AnimaticPatchError(
      `Invalid animatic patch JSON: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.shots)) {
    throw new AnimaticPatchError(`Animatic patch must be a JSON object with a 'shots' array.`);
  }
  const outShots: AnimaticShotPatch[] = [];
  for (let i = 0; i < parsed.shots.length; i++) {
    const raw = parsed.shots[i];
    if (!isPlainObject(raw) || typeof raw.panelId !== "string" || !raw.panelId.trim()) {
      throw new AnimaticPatchError(`Patch entry shots[${i}] requires a non-empty 'panelId'.`);
    }
    const entry: AnimaticShotPatch = { panelId: raw.panelId.trim() };
    if (raw.durationMs !== undefined) {
      if (
        typeof raw.durationMs !== "number" ||
        !Number.isFinite(raw.durationMs) ||
        raw.durationMs < 300 ||
        raw.durationMs > 60000
      ) {
        throw new AnimaticPatchError(
          `Patch entry '${entry.panelId}': 'durationMs' must be a number between 300 and 60000.`,
        );
      }
      entry.durationMs = Math.round(raw.durationMs);
    }
    if (raw.camera !== undefined) {
      if (typeof raw.camera !== "string" || !VALID_CAMERAS.has(raw.camera as AnimaticCameraPreset)) {
        throw new AnimaticPatchError(
          `Patch entry '${entry.panelId}': invalid 'camera' preset '${String(raw.camera)}'.`,
        );
      }
      entry.camera = raw.camera as AnimaticCameraPreset;
    }
    if (raw.transitionIn !== undefined) {
      if (
        typeof raw.transitionIn !== "string" ||
        !VALID_TRANSITIONS.has(raw.transitionIn as AnimaticTransition)
      ) {
        throw new AnimaticPatchError(
          `Patch entry '${entry.panelId}': invalid 'transitionIn' '${String(raw.transitionIn)}'.`,
        );
      }
      entry.transitionIn = raw.transitionIn as AnimaticTransition;
    }
    if (raw.subtitle !== undefined) {
      if (typeof raw.subtitle !== "string") {
        throw new AnimaticPatchError(`Patch entry '${entry.panelId}': 'subtitle' must be a string.`);
      }
      entry.subtitle = raw.subtitle;
    }
    if (raw.directorNote !== undefined) {
      if (typeof raw.directorNote !== "string") {
        throw new AnimaticPatchError(
          `Patch entry '${entry.panelId}': 'directorNote' must be a string.`,
        );
      }
      entry.directorNote = raw.directorNote;
    }
    outShots.push(entry);
  }
  return { shots: outShots };
}

export function applyAnimaticPatch(
  animatic: KanonAnimatic,
  patch: AnimaticPatch,
): KanonAnimatic {
  const byId = new Map<string, AnimaticShotPatch>();
  for (const p of patch.shots) {
    byId.set(p.panelId, p);
  }
  const patchedShots = animatic.shots.map((shot) => {
    const p = byId.get(shot.panelId);
    if (!p) return shot;
    return {
      ...shot,
      ...(p.durationMs !== undefined ? { durationMs: p.durationMs } : {}),
      ...(p.camera !== undefined ? { camera: cameraPresetToMotion(p.camera) } : {}),
      ...(p.transitionIn !== undefined ? { transitionIn: p.transitionIn } : {}),
      ...(p.subtitle !== undefined ? { subtitle: p.subtitle } : {}),
      ...(p.directorNote !== undefined ? { directorNote: p.directorNote } : {}),
    };
  });
  return recalculateTimeline({ ...animatic, shots: patchedShots });
}

export function formatAnimaticJson(animatic: KanonAnimatic): string {
  return `${canonicalStringify(animatic, 2)}\n`;
}

function formatTimestamp(ms: number, decimalSep: "," | "."): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(mins).padStart(2, "0")}:` +
    `${String(secs).padStart(2, "0")}` +
    `${decimalSep}${String(millis).padStart(3, "0")}`
  );
}

export function formatAnimaticSrt(animatic: KanonAnimatic): string {
  if (animatic.shots.length === 0) return "";
  const blocks: string[] = [];
  for (let i = 0; i < animatic.shots.length; i++) {
    const s = animatic.shots[i]!;
    blocks.push(
      [
        String(i + 1),
        `${formatTimestamp(s.startMs, ",")} --> ${formatTimestamp(s.endMs, ",")}`,
        s.subtitle.replace(/\r?\n/g, " "),
      ].join("\n"),
    );
  }
  return `${blocks.join("\n\n")}\n`;
}

export function formatAnimaticVtt(animatic: KanonAnimatic): string {
  const blocks: string[] = ["WEBVTT"];
  for (const s of animatic.shots) {
    blocks.push(
      [
        `${formatTimestamp(s.startMs, ".")} --> ${formatTimestamp(s.endMs, ".")}`,
        s.subtitle.replace(/\r?\n/g, " "),
      ].join("\n"),
    );
  }
  return `${blocks.join("\n\n")}\n`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function formatAnimaticHtml(animatic: KanonAnimatic): string {
  const dataLiteral = safeScriptJson(animatic);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Animatic — ${escapeHtml(animatic.title)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; display: flex; flex-direction: column; min-height: 100vh; }
    header { padding: 0.9rem 1.4rem; background: #0f172a; border-bottom: 1px solid #1e293b; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
    header h1 { margin: 0; font-size: 1.1rem; }
    header .meta { font-size: 0.8rem; color: #94a3b8; font-family: monospace; }
    main { width: 100%; max-width: 1040px; margin: 0 auto; padding: 1.2rem; display: flex; flex-direction: column; gap: 0.9rem; flex: 1; }
    .stage-wrap { position: relative; width: 100%; aspect-ratio: 16 / 9; background: #090d16; border: 1px solid #1e293b; border-radius: 12px; overflow: hidden; }
    .stage-svg { width: 100%; height: 100%; transform-origin: center center; will-change: transform, opacity; display: block; }
    .hud-top { position: absolute; top: 12px; left: 14px; right: 14px; display: flex; justify-content: space-between; pointer-events: none; font-family: monospace; font-size: 0.78rem; }
    .pill { background: rgba(15, 23, 42, 0.85); border: 1px solid #334155; padding: 0.2rem 0.55rem; border-radius: 999px; color: #e2e8f0; }
    .pill.shot { color: #7dd3fc; border-color: #0369a1; }
    .subtitle-bar { position: absolute; left: 6%; right: 6%; bottom: 18px; text-align: center; background: rgba(2, 6, 23, 0.82); border: 1px solid rgba(51, 65, 85, 0.75); border-radius: 8px; padding: 0.55rem 0.9rem; font-size: 1rem; line-height: 1.35; text-shadow: 0 1px 2px #000; }
    .fx-overlay { position: absolute; inset: 0; pointer-events: none; opacity: 0; }
    .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; background: #0f172a; padding: 0.75rem; border-radius: 10px; border: 1px solid #1e293b; }
    button, select { background: #1e293b; color: #f8fafc; border: 1px solid #334155; border-radius: 6px; padding: 0.4rem 0.75rem; font-size: 0.85rem; cursor: pointer; }
    button:hover, select:hover { background: #334155; }
    button.active { background: #0369a1; border-color: #38bdf8; }
    .scrubber { flex: 1; min-width: 180px; accent-color: #38bdf8; cursor: pointer; }
    .timecode { font-family: monospace; font-size: 0.85rem; color: #cbd5e1; min-width: 118px; text-align: right; }
    .info-panel { background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 0.85rem 1rem; font-size: 0.85rem; display: flex; flex-direction: column; gap: 0.4rem; }
    .tags { display: flex; flex-wrap: wrap; gap: 0.35rem; }
    .tag { font-size: 0.7rem; font-family: monospace; background: #1e293b; color: #cbd5e1; padding: 0.1rem 0.45rem; border-radius: 4px; }
    details pre { white-space: pre-wrap; word-break: break-word; background: #020617; border: 1px solid #1e293b; border-radius: 6px; padding: 0.5rem; margin: 0.4rem 0 0; font-size: 0.75rem; color: #94a3b8; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(animatic.title)}</h1>
    <div class="meta">${escapeHtml(animatic.file)} &middot; ${animatic.totalShots} shots &middot; ${animatic.fps}fps &middot; ${animatic.wpm}wpm &middot; ${escapeHtml(animatic.schemaVersion)}</div>
  </header>
  <main>
    <div class="stage-wrap">
      <svg id="stageSvg" class="stage-svg" viewBox="0 0 640 360" xmlns="http://www.w3.org/2000/svg"></svg>
      <div id="fxOverlay" class="fx-overlay"></div>
      <div class="hud-top">
        <span id="hudLeft" class="pill"></span>
        <span id="hudRight" class="pill shot"></span>
      </div>
      <div id="subtitleBar" class="subtitle-bar"></div>
    </div>
    <div class="controls">
      <button id="prevBtn" title="Previous shot">&#9664;</button>
      <button id="playBtn" class="active">Play</button>
      <button id="nextBtn" title="Next shot">&#9654;</button>
      <select id="sceneSelect" aria-label="Jump to scene"></select>
      <input id="scrubber" class="scrubber" type="range" min="0" max="${Math.max(1, animatic.totalDurationMs)}" value="0" step="10"/>
      <select id="speedSelect" aria-label="Playback speed">
        <option value="0.5">0.5x</option>
        <option value="1" selected>1x</option>
        <option value="1.5">1.5x</option>
        <option value="2">2x</option>
      </select>
      <button id="voiceBtn" title="Toggle browser speech preview (optional)">Voice: Off</button>
      <span id="timecode" class="timecode">00:00.0 / 00:00.0</span>
    </div>
    <div class="info-panel">
      <div id="castLine"></div>
      <div id="tagLine" class="tags"></div>
      <details>
        <summary>Continuity-locked prompt brief</summary>
        <pre id="promptPre"></pre>
      </details>
    </div>
  </main>
  <script>
  (function () {
    const DATA = ${dataLiteral};
    const stageSvg = document.getElementById("stageSvg");
    const fxOverlay = document.getElementById("fxOverlay");
    const hudLeft = document.getElementById("hudLeft");
    const hudRight = document.getElementById("hudRight");
    const subtitleBar = document.getElementById("subtitleBar");
    const castLine = document.getElementById("castLine");
    const tagLine = document.getElementById("tagLine");
    const promptPre = document.getElementById("promptPre");
    const scrubber = document.getElementById("scrubber");
    const timecode = document.getElementById("timecode");
    const playBtn = document.getElementById("playBtn");
    const prevBtn = document.getElementById("prevBtn");
    const nextBtn = document.getElementById("nextBtn");
    const speedSelect = document.getElementById("speedSelect");
    const sceneSelect = document.getElementById("sceneSelect");
    const voiceBtn = document.getElementById("voiceBtn");

    for (const sc of DATA.scenes) {
      const opt = document.createElement("option");
      opt.value = String(sc.startMs);
      opt.textContent = sc.name + " (" + sc.shotCount + ")";
      sceneSelect.appendChild(opt);
    }

    let playing = false;
    let voiceOn = false;
    let currentMs = 0;
    let lastTs = null;
    let renderedShotIdx = -1;

    function fmt(ms) {
      const safe = Math.max(0, ms);
      const m = Math.floor(safe / 60000);
      const s = Math.floor((safe % 60000) / 1000);
      const d = Math.floor((safe % 1000) / 100);
      return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + d;
    }

    function esc(s) {
      return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function findShotIndex(ms) {
      if (!DATA.shots.length) return -1;
      for (let i = 0; i < DATA.shots.length; i++) {
        if (ms < DATA.shots[i].endMs) return i;
      }
      return DATA.shots.length - 1;
    }

    function speakShot(shot) {
      if (!voiceOn || !("speechSynthesis" in window)) return;
      window.speechSynthesis.cancel();
      if (shot.audioCue && shot.audioCue.kind === "dialogue") {
        const u = new SpeechSynthesisUtterance(shot.audioCue.text);
        u.pitch = shot.audioCue.pitchHint || 1;
        u.rate = Math.min(1.5, Math.max(0.7, Number(speedSelect.value) || 1));
        window.speechSynthesis.speak(u);
      }
    }

    function renderShotSvg(shot) {
      const roomX = 72, roomY = 66, roomW = 496, roomH = 216;
      const border = shot.continuityTags.includes("RECOUNT") ? "#dc2626"
        : shot.continuityTags.includes("FLASHBACK") ? "#7c3aed"
        : shot.continuityTags.includes("FLASHFORWARD") ? "#0284c7" : "#334155";
      const parts = [
        '<rect width="640" height="360" fill="#090d16"/>',
        '<rect x="' + roomX + '" y="' + roomY + '" width="' + roomW + '" height="' + roomH + '" rx="12" fill="#131c31" stroke="' + border + '" stroke-width="3"/>'
      ];
      if (shot.camera.preset === "split") {
        parts.push('<line x1="320" y1="' + roomY + '" x2="320" y2="' + (roomY + roomH) + '" stroke="#38bdf8" stroke-width="2" stroke-dasharray="8 6"/>');
      }
      const bgIds = new Set((shot.backgroundCharacters || []).map(function (b) { return b.id; }));
      const active = shot.presentCharacters.filter(function (c) { return !bgIds.has(c.id); });
      const drawChars = active.length > 0 ? active : shot.presentCharacters.slice(0, 8);
      const parked = active.length > 0 ? (shot.backgroundCharacters || []).length : Math.max(0, shot.presentCharacters.length - drawChars.length);

      for (let i = 0; i < drawChars.length; i++) {
        const c = drawChars[i];
        const cx = roomX + Math.round(((i + 1) / (drawChars.length + 1)) * roomW);
        const cy = roomY + (i % 2 === 0 ? 86 : 128);
        const isFocus = shot.focus === c.id;
        const fill = !c.alive ? "#475569" : c.persona ? "#a855f7" : isFocus ? "#38bdf8" : "#22c55e";
        parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="' + (isFocus ? 26 : 22) + '" fill="' + fill + '" stroke="' + (isFocus ? "#f8fafc" : "#020617") + '" stroke-width="' + (isFocus ? 4 : 2) + '"/>');
        parts.push('<text x="' + cx + '" y="' + (cy + 5) + '" text-anchor="middle" fill="#020617" font-size="14" font-weight="700" font-family="sans-serif">' + esc(c.displayName.slice(0, 2).toUpperCase()) + '</text>');
        parts.push('<text x="' + cx + '" y="' + (cy + 42) + '" text-anchor="middle" fill="#e2e8f0" font-size="12" font-family="sans-serif">' + esc(c.displayName + (c.persona ? "*" : "")) + '</text>');
      }
      if (parked > 0) {
        parts.push('<text x="' + (roomX + roomW - 10) + '" y="' + (roomY + 22) + '" text-anchor="end" fill="#64748b" font-size="11" font-family="monospace">+' + parked + ' parked</text>');
      }
      const props = shot.propsInScene.slice(0, 6);
      for (let j = 0; j < props.length; j++) {
        const pr = props[j];
        const px = roomX + 16 + j * 78;
        const py = roomY + roomH - 32;
        parts.push('<rect x="' + px + '" y="' + py + '" width="70" height="20" rx="5" fill="#f59e0b" fill-opacity="0.2" stroke="#f59e0b" stroke-width="1"/>');
        parts.push('<text x="' + (px + 35) + '" y="' + (py + 14) + '" text-anchor="middle" fill="#fde68a" font-size="10" font-family="monospace">' + esc(pr.id.slice(0, 10)) + '</text>');
      }
      if (shot.adjacentLocations.length > 0) {
        parts.push('<text x="' + (roomX + 10) + '" y="' + (roomY + 22) + '" fill="#64748b" font-size="11" font-family="monospace">-&gt; ' + esc(shot.adjacentLocations.slice(0, 3).join(", ")) + '</text>');
      }
      stageSvg.innerHTML = parts.join("");
    }

    function updateView(triggerAudio) {
      const idx = findShotIndex(currentMs);
      timecode.textContent = fmt(currentMs) + " / " + fmt(DATA.totalDurationMs);
      scrubber.value = String(Math.round(currentMs));
      if (idx < 0) {
        subtitleBar.textContent = "No shots.";
        return;
      }
      const shot = DATA.shots[idx];
      if (idx !== renderedShotIdx) {
        renderedShotIdx = idx;
        renderShotSvg(shot);
        hudLeft.textContent = shot.panelId + " · " + shot.sceneName + " · " + (shot.location || "OFFSCREEN");
        hudRight.textContent = shot.shotType + " · " + shot.camera.preset;
        subtitleBar.textContent = shot.subtitle;
        const castNames = shot.presentCharacters.map(function (c) { return c.displayName + (c.persona ? "*" : ""); }).join(", ") || "—";
        const bgCount = (shot.backgroundCharacters || []).length;
        castLine.textContent = "Cast: " + castNames + (bgCount > 0 ? " (+" + bgCount + " parked)" : "");
        tagLine.innerHTML = shot.continuityTags.map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join("");
        promptPre.textContent = shot.promptBrief;
        if (triggerAudio) speakShot(shot);
      }

      const localMs = Math.max(0, currentMs - shot.startMs);
      const t = Math.min(1, localMs / Math.max(1, shot.durationMs));
      const scale = shot.camera.startScale + (shot.camera.endScale - shot.camera.startScale) * t;
      let tx = shot.camera.startX + (shot.camera.endX - shot.camera.startX) * t;
      let ty = shot.camera.startY + (shot.camera.endY - shot.camera.startY) * t;
      if (shot.camera.preset === "shake") {
        tx += Math.sin(localMs * 0.08) * 5;
        ty += Math.cos(localMs * 0.11) * 3;
      }
      stageSvg.style.transform = "translate(" + tx.toFixed(1) + "px, " + ty.toFixed(1) + "px) scale(" + scale.toFixed(3) + ")";

      // Transition overlay at shot start (first 320ms)
      const tr = shot.transitionIn;
      if (tr !== "cut" && localMs < 320) {
        const p = 1 - localMs / 320;
        fxOverlay.style.opacity = String(p.toFixed(2));
        fxOverlay.style.background = tr === "flash" ? "#f8fafc" : tr === "glitch" ? "#dc2626" : tr === "dissolve" ? "#1e1b4b" : "#000000";
      } else {
        fxOverlay.style.opacity = "0";
      }
    }

    function tick(ts) {
      if (!playing) return;
      if (lastTs === null) lastTs = ts;
      const dt = (ts - lastTs) * (Number(speedSelect.value) || 1);
      lastTs = ts;
      currentMs += dt;
      if (currentMs >= DATA.totalDurationMs) {
        currentMs = DATA.totalDurationMs;
        playing = false;
        playBtn.textContent = "Play";
        lastTs = null;
        if ("speechSynthesis" in window) window.speechSynthesis.cancel();
        updateView(false);
        return;
      }
      updateView(true);
      requestAnimationFrame(tick);
    }

    function setPlaying(next) {
      playing = next;
      playBtn.textContent = playing ? "Pause" : "Play";
      lastTs = null;
      if (playing) {
        if (currentMs >= DATA.totalDurationMs) { currentMs = 0; renderedShotIdx = -1; }
        requestAnimationFrame(tick);
      } else if ("speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    }

    playBtn.addEventListener("click", function () { setPlaying(!playing); });
    prevBtn.addEventListener("click", function () {
      const idx = Math.max(0, findShotIndex(currentMs) - 1);
      if (DATA.shots[idx]) { currentMs = DATA.shots[idx].startMs; renderedShotIdx = -1; updateView(true); }
    });
    nextBtn.addEventListener("click", function () {
      const idx = Math.min(DATA.shots.length - 1, findShotIndex(currentMs) + 1);
      if (DATA.shots[idx]) { currentMs = DATA.shots[idx].startMs; renderedShotIdx = -1; updateView(true); }
    });
    scrubber.addEventListener("input", function () {
      currentMs = Number(scrubber.value) || 0;
      renderedShotIdx = -1;
      updateView(false);
    });
    sceneSelect.addEventListener("change", function () {
      currentMs = Number(sceneSelect.value) || 0;
      renderedShotIdx = -1;
      updateView(playing);
    });
    voiceBtn.addEventListener("click", function () {
      voiceOn = !voiceOn;
      voiceBtn.textContent = voiceOn ? "Voice: On" : "Voice: Off";
      voiceBtn.classList.toggle("active", voiceOn);
      if (!voiceOn && "speechSynthesis" in window) window.speechSynthesis.cancel();
    });
    window.addEventListener("keydown", function (e) {
      if (e.code === "Space" && e.target === document.body) { e.preventDefault(); setPlaying(!playing); }
    });

    updateView(false);
  })();
  </script>
</body>
</html>
`;
}
