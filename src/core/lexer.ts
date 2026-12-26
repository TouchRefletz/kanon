import type { Diagnostic } from "./diagnostics.js";
import { createSpan, type Position, type Span } from "./span.js";

export type TokenKind =
  // Literals & identifiers
  | "Ident"
  | "String"
  | "Int"
  | "Float"
  | "Duration"
  // Keywords
  | "KwLocation"
  | "KwFact"
  | "KwCharacter"
  | "KwItem"
  | "KwWorld"
  | "KwLaw"
  | "KwAxiom"
  | "KwScene"
  | "KwConst"
  | "KwVar"
  | "KwTrue"
  | "KwFalse"
  | "KwNull"
  | "KwImplies"
  | "KwPrev"
  | "KwRequires"
  | "KwSet"
  | "KwTransfer"
  | "KwTo"
  | "KwLearn"
  | "KwAs"
  | "KwOverride"
  | "KwPermanent"
  | "KwBecause"
  | "KwDialogue"
  | "KwAction"
  | "KwPersona"
  | "KwOf"
  | "KwAssume"
  | "KwUnmask"
  | "KwForall"
  | "KwExists"
  | "KwWhere"
  | "KwCount"
  | "KwOnce"
  | "KwEventually"
  | "KwWithin"
  | "KwPred"
  | "KwTrait"
  | "KwFor"
  | "KwImport"
  | "KwContinues"
  | "KwFlashback"
  | "KwFlashforward"
  | "KwBroadcast"
  | "KwAllow"
  | "KwForget"
  | "KwCheckpoint"
  | "KwRewind"
  | "KwMove"
  | "KwObserve"
  | "KwAttach"
  | "KwDetach"
  | "KwDestroy"
  // Punctuation & delimiters
  | "LBrace"
  | "RBrace"
  | "LBracket"
  | "RBracket"
  | "LParen"
  | "RParen"
  | "Colon"
  | "Comma"
  | "Dot"
  | "Question"
  | "QuestionDot"
  | "At"
  // Operators
  | "Eq"
  | "EqEq"
  | "BangEq"
  | "Bang"
  | "AndAnd"
  | "OrOr"
  | "Lt"
  | "LtEq"
  | "Gt"
  | "GtEq"
  | "FatArrow"
  | "Plus"
  | "Minus"
  | "Star"
  | "Slash"
  // End of file
  | "EOF";

export interface Token {
  kind: TokenKind;
  lexeme: string;
  span: Span;
}

const KEYWORDS = new Map<string, TokenKind>([
  ["location", "KwLocation"],
  ["fact", "KwFact"],
  ["character", "KwCharacter"],
  ["item", "KwItem"],
  ["world", "KwWorld"],
  ["law", "KwLaw"],
  ["axiom", "KwAxiom"],
  ["scene", "KwScene"],
  ["const", "KwConst"],
  ["var", "KwVar"],
  ["true", "KwTrue"],
  ["false", "KwFalse"],
  ["null", "KwNull"],
  ["implies", "KwImplies"],
  ["prev", "KwPrev"],
  ["requires", "KwRequires"],
  ["set", "KwSet"],
  ["transfer", "KwTransfer"],
  ["to", "KwTo"],
  ["learn", "KwLearn"],
  ["as", "KwAs"],
  ["override", "KwOverride"],
  ["permanent", "KwPermanent"],
  ["because", "KwBecause"],
  ["dialogue", "KwDialogue"],
  ["action", "KwAction"],
  ["persona", "KwPersona"],
  ["of", "KwOf"],
  ["assume", "KwAssume"],
  ["unmask", "KwUnmask"],
  ["forall", "KwForall"],
  ["exists", "KwExists"],
  ["where", "KwWhere"],
  ["count", "KwCount"],
  ["once", "KwOnce"],
  ["eventually", "KwEventually"],
  ["within", "KwWithin"],
  ["pred", "KwPred"],
  ["trait", "KwTrait"],
  ["for", "KwFor"],
  ["import", "KwImport"],
  ["continues", "KwContinues"],
  ["flashback", "KwFlashback"],
  ["flashforward", "KwFlashforward"],
  ["broadcast", "KwBroadcast"],
  ["allow", "KwAllow"],
  ["forget", "KwForget"],
  ["checkpoint", "KwCheckpoint"],
  ["rewind", "KwRewind"],
  ["move", "KwMove"],
  ["observe", "KwObserve"],
  ["attach", "KwAttach"],
  ["detach", "KwDetach"],
  ["destroy", "KwDestroy"],
]);

const SINGLE_CHAR_TOKENS = new Map<string, TokenKind>([
  ["{", "LBrace"],
  ["}", "RBrace"],
  ["[", "LBracket"],
  ["]", "RBracket"],
  ["(", "LParen"],
  [")", "RParen"],
  [":", "Colon"],
  [",", "Comma"],
  [".", "Dot"],
  ["?", "Question"],
  ["@", "At"],
  ["=", "Eq"],
  ["!", "Bang"],
  ["<", "Lt"],
  [">", "Gt"],
  ["+", "Plus"],
  ["-", "Minus"],
  ["*", "Star"],
  ["/", "Slash"],
]);

const IDENT_START_RE = /^[\p{ID_Start}_]$/u;
const IDENT_PART_RE = /^[\p{ID_Continue}]$/u;
const HEX_4_RE = /^[0-9a-fA-F]{4}$/;

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return ch.length > 0 && IDENT_START_RE.test(ch);
}

function isIdentPart(ch: string): boolean {
  return ch.length > 0 && IDENT_PART_RE.test(ch);
}

function formatCodePoint(ch: string): string {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return "";
  return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
}

export interface LexResult {
  tokens: Token[];
  diagnostics: Diagnostic[];
}

export function tokenize(source: string, file: string): LexResult {
  const tokens: Token[] = [];
  const diagnostics: Diagnostic[] = [];

  let offset = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  let column = 1;

  const pos = (): Position => ({ line, column, offset });
  const isAtEnd = (): boolean => offset >= source.length;
  const codePointAtOffset = (idx: number): string => {
    const cp = source.codePointAt(idx);
    return cp === undefined ? "" : String.fromCodePoint(cp);
  };
  const peek = (ahead = 0): string => {
    if (ahead === 0) return codePointAtOffset(offset);
    let idx = offset;
    for (let i = 0; i < ahead; i++) {
      if (idx >= source.length) return "";
      const cp = source.codePointAt(idx)!;
      idx += cp > 0xffff ? 2 : 1;
    }
    return codePointAtOffset(idx);
  };

  const advance = (): string => {
    const cp = source.codePointAt(offset);
    if (cp === undefined) return "";
    const ch = String.fromCodePoint(cp);
    offset += cp > 0xffff ? 2 : 1;
    if (ch === "\n") {
      line += 1;
      column = 1;
    } else if (ch === "\r") {
      if (source[offset] !== "\n") {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    } else {
      column += 1;
    }
    return ch;
  };

  while (!isAtEnd()) {
    const ch = peek();

    // Whitespace (including non-breaking space \u00A0 from Word/Google Docs)
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\u00a0") {
      advance();
      continue;
    }

    // Comments
    if (ch === "/" && peek(1) === "/") {
      while (!isAtEnd() && peek() !== "\n") {
        advance();
      }
      continue;
    }

    if (ch === "/" && peek(1) === "*") {
      const start = pos();
      advance();
      advance();
      let closed = false;
      while (!isAtEnd()) {
        if (peek() === "*" && peek(1) === "/") {
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        diagnostics.push({
          code: "LexError",
          severity: "error",
          message: "Unterminated block comment.",
          span: createSpan(file, start, pos()),
          hint: "Add '*/' to close the block comment.",
        });
      }
      continue;
    }

    const start = pos();

    // String literal
    if (ch === '"') {
      advance(); // opening quote
      let value = "";
      let closed = false;
      while (!isAtEnd()) {
        const c = peek();
        if (c === '"') {
          advance();
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") {
          break;
        }
        if (c === "\\") {
          const escStart = pos();
          const next = peek(1);
          if (next === "" || next === "\n" || next === "\r") {
            advance(); // consume trailing '\' so main loop does not emit a duplicate LexError
            break;
          }
          advance(); // consume '\'
          const esc = advance();
          switch (esc) {
            case '"':
              value += '"';
              break;
            case "'":
              value += "'";
              break;
            case "\\":
              value += "\\";
              break;
            case "n":
              value += "\n";
              break;
            case "r":
              value += "\r";
              break;
            case "t":
              value += "\t";
              break;
            case "u": {
              const hex = source.slice(offset, offset + 4);
              if (HEX_4_RE.test(hex)) {
                for (let i = 0; i < 4; i++) advance();
                value += String.fromCharCode(Number.parseInt(hex, 16));
              } else {
                diagnostics.push({
                  code: "LexError",
                  severity: "error",
                  message: `Invalid unicode escape sequence '\\u${hex}'.`,
                  span: createSpan(file, escStart, pos()),
                  hint: "Unicode escapes must use exactly 4 hex digits, e.g. \\u00E9.",
                });
              }
              break;
            }
            default:
              diagnostics.push({
                code: "LexError",
                severity: "error",
                message: `Unknown escape sequence '\\${esc}'.`,
                span: createSpan(file, escStart, pos()),
                hint: 'Valid escape sequences are \\", \\\', \\\\, \\n, \\r, \\t, \\uXXXX.',
              });
              break;
          }
        } else {
          value += advance();
        }
      }
      if (!closed) {
        diagnostics.push({
          code: "LexError",
          severity: "error",
          message: "Unterminated string literal.",
          span: createSpan(file, start, pos()),
        });
      } else {
        tokens.push({
          kind: "String",
          lexeme: value,
          span: createSpan(file, start, pos()),
        });
      }
      continue;
    }

    // Number literal (Int or Float)
    if (isDigit(ch)) {
      let raw = "";
      while (!isAtEnd() && isDigit(peek())) {
        raw += advance();
      }
      let isFloat = false;
      if (peek() === "." && isDigit(peek(1))) {
        isFloat = true;
        raw += advance(); // '.'
        while (!isAtEnd() && isDigit(peek())) {
          raw += advance();
        }
      }
      if (!isFloat) {
        const nextCh = peek();
        if ((nextCh === "m" || nextCh === "h" || nextCh === "d") && !isIdentPart(peek(1))) {
          const unit = advance();
          const durRaw = raw + unit;
          const durSpan = createSpan(file, start, pos());
          const parsedInt = Number(raw);
          if (!Number.isSafeInteger(parsedInt)) {
            diagnostics.push({
              code: "LexError",
              severity: "error",
              message: `Duration literal '${durRaw}' exceeds safe integer range (±${Number.MAX_SAFE_INTEGER}).`,
              span: durSpan,
            });
          }
          tokens.push({
            kind: "Duration",
            lexeme: durRaw,
            span: durSpan,
          });
          continue;
        }
      }
      const tokSpan = createSpan(file, start, pos());
      if (!isFloat) {
        const parsedInt = Number(raw);
        if (!Number.isSafeInteger(parsedInt)) {
          diagnostics.push({
            code: "LexError",
            severity: "error",
            message: `Integer literal '${raw}' exceeds safe integer range (±${Number.MAX_SAFE_INTEGER}).`,
            span: tokSpan,
          });
        }
      } else {
        const parsedFloat = Number.parseFloat(raw);
        if (!Number.isFinite(parsedFloat)) {
          diagnostics.push({
            code: "LexError",
            severity: "error",
            message: `Float literal '${raw}' overflows finite IEEE-754 range.`,
            span: tokSpan,
          });
        }
      }
      tokens.push({
        kind: isFloat ? "Float" : "Int",
        lexeme: raw,
        span: tokSpan,
      });
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(ch)) {
      let raw = "";
      while (!isAtEnd() && isIdentPart(peek())) {
        raw += advance();
      }
      const kind = KEYWORDS.get(raw) ?? "Ident";
      tokens.push({
        kind,
        lexeme: raw,
        span: createSpan(file, start, pos()),
      });
      continue;
    }

    // Two-character operators
    const two = ch + peek(1);
    if (two === "==") {
      advance();
      advance();
      tokens.push({ kind: "EqEq", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "!=") {
      advance();
      advance();
      tokens.push({ kind: "BangEq", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "&&") {
      advance();
      advance();
      tokens.push({ kind: "AndAnd", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "||") {
      advance();
      advance();
      tokens.push({ kind: "OrOr", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "<=") {
      advance();
      advance();
      tokens.push({ kind: "LtEq", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === ">=") {
      advance();
      advance();
      tokens.push({ kind: "GtEq", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "=>") {
      advance();
      advance();
      tokens.push({ kind: "FatArrow", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }
    if (two === "?.") {
      advance();
      advance();
      tokens.push({ kind: "QuestionDot", lexeme: two, span: createSpan(file, start, pos()) });
      continue;
    }

    // Single-character tokens
    advance();
    const singleKind = SINGLE_CHAR_TOKENS.get(ch);
    if (singleKind) {
      tokens.push({
        kind: singleKind,
        lexeme: ch,
        span: createSpan(file, start, pos()),
      });
    } else {
      const cp = ch.codePointAt(0) ?? 0;
      const isNonAsciiOrCtrl = cp < 0x20 || cp >= 0x7f;
      const display = isNonAsciiOrCtrl ? `'${ch}' (${formatCodePoint(ch)})` : `'${ch}'`;
      let hint: string | undefined;
      if (ch === "\u201c" || ch === "\u201d" || ch === "\u2018" || ch === "\u2019") {
        hint = "Use straight double quotes '\"' instead of curly/smart quotes.";
      } else if (ch === ";") {
        hint = "Semicolons are not used in Kanon.";
      } else if (ch === "&") {
        hint = "Did you mean logical AND '&&'?";
      } else if (ch === "|") {
        hint = "Did you mean logical OR '||'?";
      } else if (ch === "\u200b" || ch === "\ufeff") {
        hint = "Remove invisible zero-width/BOM character pasted from an editor.";
      }
      diagnostics.push({
        code: "LexError",
        severity: "error",
        message: `Unexpected character ${display}.`,
        span: createSpan(file, start, pos()),
        ...(hint ? { hint } : {}),
      });
    }
  }

  tokens.push({
    kind: "EOF",
    lexeme: "",
    span: createSpan(file, pos(), pos()),
  });

  return { tokens, diagnostics };
}
