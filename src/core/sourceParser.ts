export type SourceFormat = "fountain" | "markdown";

export interface ParsedSourceDialogue {
  speakerRaw: string;
  text: string;
  cleanText: string;
  line: number;
  parenthetical?: string;
  throughRaw?: string;
}

export interface ParsedSourceAction {
  text: string;
  line: number;
}

export interface ParsedSourceScene {
  startLine: number;
  endLine: number;
  format: SourceFormat;
  rawText: string;
  headings: string[];
  locationHints: string[];
  dialogues: ParsedSourceDialogue[];
  actions: ParsedSourceAction[];
}

const FOUNTAIN_HEADING_RE = /^(?:INT|EXT|EST|INT\.?\/EXT|I\/E)(?:\.|\s)/i;
const FOUNTAIN_UPPER_HEADING_RE = /^(?:INT|EXT|EST|INT\.?\/EXT|I\/E)(?:\.|\s)/;
const FOUNTAIN_TRANSITION_RE = /TO:\s*$/;
const FOUNTAIN_CUE_RE = /^@?([\p{Lu}\p{N}.'\- ]+?)((?:\s*\([^)]+\))*)\s*\^?$/u;
const HAS_LETTER_RE = /\p{L}/u;

const MARKDOWN_METADATA_LABELS = new Set<string>([
  "scene",
  "local",
  "location",
  "em cena",
  "estado",
  "itens",
  "items",
  "fonte",
  "source",
  "previous",
  "next",
  "note",
  "notes",
  "observacao",
  "revisao",
  "pagina solicitada",
  "coletado em",
  "credit",
  "title",
  "titulo",
  "cena",
  "personagens",
  "characters",
  "cast",
]);

function stripDiacritics(raw: string): string {
  return raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function normalizeLabelKey(raw: string): string {
  return stripDiacritics(raw).toLowerCase().replace(/\s+/g, " ").trim();
}

export function detectSourceFormat(filePath: string, content?: string): SourceFormat {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".fountain")) return "fountain";
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".txt")) {
    return "markdown";
  }
  if (content) {
    const lines = content.split(/\r?\n/);
    let headingHits = 0;
    for (const line of lines) {
      if (FOUNTAIN_UPPER_HEADING_RE.test(line.trim())) {
        headingHits += 1;
        if (headingHits >= 2) return "fountain";
      }
    }
  }
  return "markdown";
}

export function stripInlineStageDirections(raw: string): string {
  return raw
    // Fountain inline notes [[...]]
    .replace(/\[\[[\s\S]*?\]\]/g, " ")
    // Markdown italic parentheticals *(...)* or plain (...)
    .replace(/\*?\([^)\n]*\)\*?/g, " ")
    // Unclosed trailing italic parenthetical *(...* (common in wiki transcripts)
    .replace(/\*\([^*\n]*\*?/g, " ")
    // Unwrap emphasis markers preserving inner words (e.g. *I* -> I, **word** -> word)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_($|\s)/g, "$1$2$3")
    .replace(/\*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeForMatch(raw: string): string {
  return stripDiacritics(stripInlineStageDirections(raw))
    .toLowerCase()
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014\u2026]/g, " ")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    // Remove standalone apostrophes while preserving contractions like don't
    .replace(/(^|\s)'+|'+(\s|$)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapOuterQuotes(raw: string): string {
  const t = raw.trim();
  if (
    t.length >= 2 &&
    ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("\u201c") && t.endsWith("\u201d")))
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function extractThroughFromParen(paren: string | undefined): string | undefined {
  if (!paren) return undefined;
  const m = /^through\s+(.+)$/i.exec(paren.trim());
  return m ? m[1]!.trim() : undefined;
}

/**
 * Splits real-world glued wiki/HTML-to-Markdown transcript lines like:
 *   `Scene: Vault.*Nooroo: Many centuries ago...`
 *   `*(action)*Mr. Smith: Hello!`
 *   `Alice: *(giggles)*Bob: Hey!`
 * without splitting normal prose sentences containing colons.
 */
const GLUED_CUE_AT_START_RE =
  /^\s*\*{0,2}([\p{Lu}][\p{L}\p{N}.'\-]*(?:\s+[\p{L}\p{N}.'\-]+){0,3})\s*(?:\*\([^)\n]*\)\*|\([^)\n]*\))?\s*\*{0,2}:/u;

export function splitGluedTranscriptLine(rawLine: string): string[] {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith(">") || trimmed.startsWith("#")) return [trimmed];

  const parts: string[] = [];
  let lastIdx = 0;
  for (let i = 0; i < trimmed.length - 2; i++) {
    const ch = trimmed[i];
    if (ch !== "*" && ch !== ")" && ch !== "]") continue;
    // Keep closing `)*` / `]*` together so `*` does not stick to the next speaker cue
    if ((ch === ")" || ch === "]") && trimmed[i + 1] === "*") continue;
    const rest = trimmed.slice(i + 1);
    const cueMatch = GLUED_CUE_AT_START_RE.exec(rest);
    if (!cueMatch) continue;
    const cueLabel = normalizeLabelKey(cueMatch[1]!);
    if (cueLabel.length < 2) continue;
    if (MARKDOWN_METADATA_LABELS.has(cueLabel) && cueLabel !== "scene") continue;
    const before = trimmed.slice(lastIdx, i + 1).trim();
    if (before.length > 0) parts.push(before);
    let nextStart = i + 1;
    while (nextStart < trimmed.length && /\s/.test(trimmed[nextStart]!)) {
      nextStart += 1;
    }
    lastIdx = nextStart;
    i = nextStart;
  }
  const tail = trimmed.slice(lastIdx).trim();
  if (tail.length > 0) parts.push(tail);
  return parts.length > 0 ? parts : [trimmed];
}

function parseMarkdownDialogueSegment(
  seg: string,
  line: number,
): ParsedSourceDialogue | null {
  const s = seg.trim();
  if (s.length === 0) return null;

  // 1. Blockquote bold: `> **SPEAKER** *(note)*: text` or `> **SPEAKER:** text`
  let m = /^>\s*\*\*([^*:]+?):\*\*\s*(.+)$/.exec(s);
  if (m) {
    const speakerRaw = m[1]!.trim();
    const text = unwrapOuterQuotes(m[2]!);
    return { speakerRaw, text, cleanText: stripInlineStageDirections(text), line };
  }
  m = /^>\s*\*\*([^*:]+?)\*\*\s*(?:\*?\(([^)]+)\)\*?\s*)?:\s*(.+)$/.exec(s);
  if (m) {
    const speakerRaw = m[1]!.trim();
    const parenthetical = m[2]?.trim();
    const throughRaw = extractThroughFromParen(parenthetical);
    const text = unwrapOuterQuotes(m[3]!);
    return {
      speakerRaw,
      text,
      cleanText: stripInlineStageDirections(text),
      line,
      ...(parenthetical ? { parenthetical } : {}),
      ...(throughRaw ? { throughRaw } : {}),
    };
  }

  // 2. Bold speaker: `**SPEAKER:** text` or `**SPEAKER** *(note)*: text`
  m = /^\*\*([^*:]+?):\*\*\s*(.+)$/.exec(s);
  if (m) {
    const speakerRaw = m[1]!.trim();
    if (MARKDOWN_METADATA_LABELS.has(normalizeLabelKey(speakerRaw))) return null;
    const text = unwrapOuterQuotes(m[2]!);
    return { speakerRaw, text, cleanText: stripInlineStageDirections(text), line };
  }
  m = /^\*\*([^*:]+?)\*\*\s*(?:\*?\(([^)]+)\)\*?\s*)?:\s*(.+)$/.exec(s);
  if (m) {
    const speakerRaw = m[1]!.trim();
    if (MARKDOWN_METADATA_LABELS.has(normalizeLabelKey(speakerRaw))) return null;
    const parenthetical = m[2]?.trim();
    const throughRaw = extractThroughFromParen(parenthetical);
    const text = unwrapOuterQuotes(m[3]!);
    return {
      speakerRaw,
      text,
      cleanText: stripInlineStageDirections(text),
      line,
      ...(parenthetical ? { parenthetical } : {}),
      ...(throughRaw ? { throughRaw } : {}),
    };
  }

  // 3. Plain transcript speaker: `Mr. Smith (whispering): Hello there.`
  m = /^([\p{Lu}][\p{L}\p{N}.'\-]*(?:\s+[\p{L}\p{N}.'\-]+){0,3})(?:\s*\(([^)]+)\))?\s*:\s*(.+)$/u.exec(s);
  if (m) {
    const speakerRaw = m[1]!.trim();
    const labelKey = normalizeLabelKey(speakerRaw);
    if (speakerRaw.length > 40 || MARKDOWN_METADATA_LABELS.has(labelKey)) return null;
    if (!HAS_LETTER_RE.test(speakerRaw)) return null;
    const parenthetical = m[2]?.trim();
    const throughRaw = extractThroughFromParen(parenthetical);
    const text = unwrapOuterQuotes(m[3]!);
    return {
      speakerRaw,
      text,
      cleanText: stripInlineStageDirections(text),
      line,
      ...(parenthetical ? { parenthetical } : {}),
      ...(throughRaw ? { throughRaw } : {}),
    };
  }

  return null;
}

function parseFountainSlice(
  allLines: readonly string[],
  startLine: number,
  endLine: number,
): ParsedSourceScene {
  const slice = allLines.slice(startLine - 1, endLine);
  const rawText = slice.join("\n");
  const headings: string[] = [];
  const locationHints: string[] = [];
  const dialogues: ParsedSourceDialogue[] = [];
  const actions: ParsedSourceAction[] = [];

  // Strip multi-line boneyard /* ... */ while preserving 1-indexed line correspondence
  const cleaned: string[] = [];
  let inBoneyard = false;
  for (const rawLine of slice) {
    let line = rawLine;
    let out = "";
    while (line.length > 0) {
      if (inBoneyard) {
        const end = line.indexOf("*/");
        if (end === -1) {
          line = "";
        } else {
          inBoneyard = false;
          line = line.slice(end + 2);
        }
      } else {
        const start = line.indexOf("/*");
        if (start === -1) {
          out += line;
          line = "";
        } else {
          out += line.slice(0, start);
          inBoneyard = true;
          line = line.slice(start + 2);
        }
      }
    }
    cleaned.push(out);
  }

  let i = 0;
  while (i < cleaned.length) {
    const lineNum = startLine + i;
    const raw = cleaned[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Scene heading (standard INT./EXT. or forced leading dot)
    if (FOUNTAIN_HEADING_RE.test(trimmed) || (/^\.[^.]/.test(trimmed))) {
      const heading = trimmed.startsWith(".") ? trimmed.slice(1).trim() : trimmed;
      headings.push(heading);
      const strippedPrefix = heading.replace(/^(?:INT|EXT|EST|INT\.?\/EXT|I\/E)[.\s]+/i, "");
      const locPart = strippedPrefix.split(/\s+-\s+/)[0]?.trim();
      if (locPart && locPart.length > 0) locationHints.push(locPart);
      i += 1;
      continue;
    }

    // Character cue: preceded by blank line (or start), next line non-blank
    const prevBlank = i === 0 || cleaned[i - 1]!.trim().length === 0;
    const nextNonBlank = i + 1 < cleaned.length && cleaned[i + 1]!.trim().length > 0;
    if (
      prevBlank &&
      nextNonBlank &&
      !FOUNTAIN_TRANSITION_RE.test(trimmed) &&
      !trimmed.startsWith("[[")
    ) {
      const cueMatch = FOUNTAIN_CUE_RE.exec(trimmed);
      if (cueMatch && HAS_LETTER_RE.test(cueMatch[1]!)) {
        const baseName = cueMatch[1]!.trim();
        // Verify base name is uppercase (ignoring digits/punctuation)
        if (baseName === baseName.toUpperCase()) {
          const extRaw = cueMatch[2] ?? "";
          let throughRaw: string | undefined;
          let extParen: string | undefined;
          const extRe = /\(([^)]+)\)/g;
          let em: RegExpExecArray | null;
          while ((em = extRe.exec(extRaw)) !== null) {
            const inner = em[1]!.trim();
            const thr = extractThroughFromParen(inner);
            if (thr) throughRaw = thr;
            else if (!extParen) extParen = inner;
          }
          i += 1;
          const textParts: string[] = [];
          const parenParts: string[] = extParen ? [extParen] : [];
          while (i < cleaned.length && cleaned[i]!.trim().length > 0) {
            const dl = cleaned[i]!.trim();
            if (dl.startsWith("(") && dl.endsWith(")")) {
              parenParts.push(dl.slice(1, -1).trim());
            } else {
              textParts.push(dl);
            }
            i += 1;
          }
          const text = textParts.join(" ").trim();
          if (text.length > 0) {
            dialogues.push({
              speakerRaw: baseName,
              text,
              cleanText: stripInlineStageDirections(text),
              line: lineNum,
              ...(parenParts.length > 0 ? { parenthetical: parenParts.join("; ") } : {}),
              ...(throughRaw ? { throughRaw } : {}),
            });
          }
          continue;
        }
      }
    }

    // Note lines are skipped as actions
    if (/^\[\[[\s\S]*\]\]$/.test(trimmed)) {
      i += 1;
      continue;
    }

    actions.push({ text: trimmed, line: lineNum });
    i += 1;
  }

  return {
    startLine,
    endLine,
    format: "fountain",
    rawText,
    headings,
    locationHints,
    dialogues,
    actions,
  };
}

function parseMarkdownSlice(
  allLines: readonly string[],
  startLine: number,
  endLine: number,
): ParsedSourceScene {
  const slice = allLines.slice(startLine - 1, endLine);
  const rawText = slice.join("\n");
  const headings: string[] = [];
  const locationHints: string[] = [];
  const dialogues: ParsedSourceDialogue[] = [];
  const actions: ParsedSourceAction[] = [];

  for (let i = 0; i < slice.length; i++) {
    const lineNum = startLine + i;
    const rawTrimmed = slice[i]!.trim();
    if (
      rawTrimmed.length === 0 ||
      rawTrimmed === "*" ||
      /^-{3,}$/.test(rawTrimmed) ||
      /^\*\[.*\]\*?$/.test(rawTrimmed)
    ) {
      continue;
    }

    // Markdown heading
    const hMatch = /^#{1,6}\s+(.+)$/.exec(rawTrimmed);
    if (hMatch) {
      headings.push(hMatch[1]!.trim());
      continue;
    }

    // Structured screenplay metadata `**Local:** ...` / `**Location:** ...`
    const locMeta = /^\*\*(?:Local|Location):\*\*\s*(.+)$/i.exec(rawTrimmed);
    if (locMeta) {
      locationHints.push(locMeta[1]!.trim());
      continue;
    }

    // Split real-world glued wiki transcript lines
    const segments = splitGluedTranscriptLine(rawTrimmed);
    for (const seg of segments) {
      const s = seg.trim();
      if (s.length === 0 || s === "*") continue;

      // Wiki transcript scene line `Scene: Location. ...` or `[Scene: Location]`
      const sceneMatch = /^\[?\*?(?:Scene|Cena):\s*([^\]*]+)/i.exec(s);
      if (sceneMatch) {
        const body = sceneMatch[1]!.trim();
        headings.push(body);
        const firstClause = body.split(/[.\n]/)[0]?.trim();
        if (firstClause && firstClause.length > 0) {
          locationHints.push(firstClause);
        }
        continue;
      }

      const dlg = parseMarkdownDialogueSegment(s, lineNum);
      if (dlg) {
        dialogues.push(dlg);
        continue;
      }

      actions.push({ text: s, line: lineNum });
    }
  }

  return {
    startLine,
    endLine,
    format: "markdown",
    rawText,
    headings,
    locationHints,
    dialogues,
    actions,
  };
}

export function parseSourceSlice(
  allLines: readonly string[],
  startLine: number,
  endLine: number,
  format: SourceFormat,
): ParsedSourceScene {
  const safeStart = Math.max(1, startLine);
  const safeEnd = Math.min(allLines.length, Math.max(safeStart - 1, endLine));
  if (format === "fountain") {
    return parseFountainSlice(allLines, safeStart, safeEnd);
  }
  return parseMarkdownSlice(allLines, safeStart, safeEnd);
}

function splitNameTokens(raw: string): string[] {
  const expanded = raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/_/g, " ");
  return normalizeForMatch(expanded)
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

/**
 * Suggests a probable `@source L<start>-L<end>` range for an unanchored scene
 * by matching scene name tokens against source headings.
 */
export function suggestSourceAnchor(
  allLines: readonly string[],
  sceneName: string,
  format: SourceFormat,
): { startLine: number; endLine: number } | null {
  const targetTokens = new Set(splitNameTokens(sceneName));
  if (targetTokens.size === 0) return null;

  const headingLines: { line: number; text: string }[] = [];
  for (let i = 0; i < allLines.length; i++) {
    const t = allLines[i]!.trim();
    if (format === "fountain") {
      if (FOUNTAIN_HEADING_RE.test(t) || /^\.[^.]/.test(t)) {
        headingLines.push({ line: i + 1, text: t });
      }
    } else {
      const hm = /^#{1,6}\s+(.+)$/.exec(t);
      if (hm) {
        headingLines.push({ line: i + 1, text: hm[1]! });
      } else {
        const sm = /^\[?\*?(?:Scene|Cena):\s*([^\]*]+)/i.exec(t);
        if (sm) headingLines.push({ line: i + 1, text: sm[1]! });
      }
    }
  }

  let bestIdx = -1;
  let bestScore = 0;
  for (let i = 0; i < headingLines.length; i++) {
    const hTokens = splitNameTokens(headingLines[i]!.text);
    let overlap = 0;
    for (const tok of hTokens) {
      if (targetTokens.has(tok)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestIdx = i;
    }
  }

  if (bestIdx === -1 || bestScore === 0) return null;
  const startLine = headingLines[bestIdx]!.line;
  const endLine =
    bestIdx + 1 < headingLines.length
      ? headingLines[bestIdx + 1]!.line - 1
      : allLines.length;
  return { startLine, endLine };
}
