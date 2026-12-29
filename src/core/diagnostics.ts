import { getOwn } from "./safeRecord.js";
import type { Span } from "./span.js";
import type { RuntimeValue } from "./types.js";

export type Severity = "error" | "warning";

export type DiagnosticCode =
  | "LexError"
  | "ParseError"
  | "DuplicateSymbolError"
  | "ReservedSymbolError"
  | "UndefinedSymbolError"
  | "UnknownFieldError"
  | "TypeMismatchError"
  | "EpistemicError"
  | "ImmutableFieldError"
  | "InvalidSetTargetError"
  | "PrevOutsideLawError"
  | "MissingRequiredFieldError"
  | "EmptyOverrideReasonError"
  | "EmptySceneNameError"
  | "EmptyDialogueError"
  | "DivisionByZeroError"
  | "RequiresFailedError"
  | "DeadSpeakerError"
  | "DeadLearnerError"
  | "LawViolationError"
  | "OverrideAuditPending"
  | "UnnecessaryOverride"
  | "RedundantOverride"
  | "DuplicateOverride"
  | "TransferToDead"
  | "NullableAccessError"
  | "CyclicPredicateError"
  | "ShadowingError"
  | "ConflictingItemLocationError"
  | "TraitConflictError"
  | "AxiomViolationError"
  | "CannotOverrideAxiomError"
  | "PrevInStepLawError"
  | "VacuousLawWarning"
  | "CyclicFactError"
  | "DeadAssumeError"
  | "InactivePersonaError"
  | "MaskedSpeakerError"
  | "TemporalContextError"
  | "ModuleResolveError"
  | "CyclicImportError"
  | "CyclicContinuesError"
  | "DuplicateContinuesError"
  | "ImportSceneError"
  | "PendingSeriesObligation"
  | "CyclicItemContainerError"
  | "EmptyActionError"
  | "DeadActorError"
  | "MaskedActorError"
  | "RemoteItemMutationError"
  | "BroadcastFalseFactError"
  | "UndefinedCheckpointError"
  | "EmptyChannelError"
  | "MaskedRemoteContactWarning"
  | "SelfSourceLearnError"
  | "CheckpointLoadError"
  | "TransientLocationResetWarning"
  | "NumericOverflowError"
  | "ObserverLocationError"
  | "ObservationOutOfRangeError"
  | "MissingObservationEvidenceError"
  | "SecretObservationRequiresTargetError"
  | "CyclicAttachmentError"
  | "AttachmentLocationError"
  | "AttachedCharacterMoveError"
  | "DestroyedItemError"
  | "AlreadyDestroyedError"
  | "EphemeralLocationOccupiedWarning"
  | "SelfMediatedDialogueError"
  | "InvalidSourceRangeError"
  | "InvalidTimeFormatError"
  | "ClockError"
  | "UbiquityError"
  | "ImpossibleTravelError"
  | "ConcurrentMutationConflictError"
  | "InsufficientResourceError"
  | "UndefinedSetupError"
  | "UnresolvedSetupError"
  | "UnresolvedSetupWarning"
  | "DuplicateSetupWarning"
  | "DuplicatePayoffWarning"
  | "RedundantLearnWarning"
  | "DeceiveKnownFactWarning"
  | "UnusedEntityLintWarning"
  | "ImplicitClauseWarning"
  | "ImplicitClauseError";

export interface RelatedInfo {
  message: string;
  span: Span;
}

export interface Diagnostic {
  code: DiagnosticCode;
  severity: Severity;
  message: string;
  span: Span;
  hint?: string;
  related?: RelatedInfo[];
  counterexample?: Record<string, RuntimeValue>;
  trace?: string[];
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  dim: "\x1b[2m",
};

function paint(text: string, color: string, useColor: boolean): string {
  return useColor ? `${color}${text}${ANSI.reset}` : text;
}

function renderSnippet(
  span: Span,
  source: string,
  accentColor: string,
  useColor: boolean,
  label?: string,
): string[] {
  const pointer = paint("-->", ANSI.blue + ANSI.bold, useColor);
  if (source.length === 0) {
    return [`${pointer} ${span.file}:${span.start.line}:${span.start.column}`];
  }
  const cleanSource = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const lines = cleanSource.split(/\r?\n/);
  const lineIndex = span.start.line - 1;
  const lineText = lines[lineIndex] ?? "";
  const lineNumStr = String(span.start.line);
  const gutterPad = " ".repeat(lineNumStr.length);

  const startCol = Math.max(1, span.start.column);
  const sameLine = span.start.line === span.end.line;
  const rawWidth = sameLine
    ? Math.max(1, span.end.column - span.start.column)
    : Math.max(1, lineText.length - startCol + 1);
  const prefix = lineText.slice(0, startCol - 1);
  const caretPad = prefix.replace(/[^\t]/g, " ");
  const carets = "^".repeat(rawWidth);

  const bar = paint("|", ANSI.blue + ANSI.bold, useColor);
  const num = paint(lineNumStr, ANSI.blue + ANSI.bold, useColor);
  const underline = paint(
    label ? `${carets} ${label}` : carets,
    accentColor + ANSI.bold,
    useColor,
  );

  return [
    `${gutterPad} ${pointer} ${span.file}:${span.start.line}:${span.start.column}`,
    `${gutterPad} ${bar}`,
    `${num} ${bar} ${lineText}`,
    `${gutterPad} ${bar} ${caretPad}${underline}`,
  ];
}

export function formatDiagnosticAnsi(
  diag: Diagnostic,
  source: string | Readonly<Record<string, string>>,
  useColor: boolean,
): string {
  const lookupSource = (file: string): string => {
    if (typeof source === "string") return source;
    return getOwn(source, file) ?? "";
  };
  const isError = diag.severity === "error";
  const accent = isError ? ANSI.red : ANSI.yellow;
  const headerPrefix = paint(
    `${diag.severity}[${diag.code}]`,
    accent + ANSI.bold,
    useColor,
  );
  const headerMsg = paint(`: ${diag.message}`, ANSI.bold, useColor);

  const out: string[] = [`${headerPrefix}${headerMsg}`];
  out.push(...renderSnippet(diag.span, lookupSource(diag.span.file), accent, useColor));

  if (diag.related && diag.related.length > 0) {
    for (const rel of diag.related) {
      const noteLabel = paint("note", ANSI.cyan + ANSI.bold, useColor);
      out.push(`  ${noteLabel}: ${rel.message}`);
      out.push(...renderSnippet(rel.span, lookupSource(rel.span.file), ANSI.cyan, useColor));
    }
  }

  if (diag.counterexample && Object.keys(diag.counterexample).length > 0) {
    const label = paint("= counterexample:", ANSI.cyan + ANSI.bold, useColor);
    const bindings = Object.entries(diag.counterexample)
      .map(([k, v]) => `${k} = ${v === null ? "null" : String(v)}`)
      .join(", ");
    out.push(`  ${label} ${bindings}`);
  }

  if (diag.trace && diag.trace.length > 0) {
    const label = paint("= trace:", ANSI.cyan + ANSI.bold, useColor);
    out.push(`  ${label}`);
    for (const line of diag.trace) {
      out.push(`      ${line}`);
    }
  }

  if (diag.hint) {
    const helpPrefix = paint("= help:", ANSI.cyan + ANSI.bold, useColor);
    out.push(`  ${helpPrefix} ${diag.hint}`);
  }

  return out.join("\n");
}
