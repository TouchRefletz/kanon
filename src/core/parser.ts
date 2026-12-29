import type {
  ActionStmt,
  AllowStmt,
  AssumeStmt,
  AttachStmt,
  BatchSetStmt,
  BeliefEntryNode,
  BinaryOp,
  BroadcastStmt,
  BroadcastTarget,
  CharacterDecl,
  CharacterStateBlockNode,
  CharacterStateFieldNode,
  CheckpointStmt,
  ConsumeResourceStmt,
  ContinuesDecl,
  DeceiveStmt,
  Declaration,
  DestroyStmt,
  DetachStmt,
  DialogueStmt,
  DialogueThroughNode,
  Expr,
  FactDecl,
  FactionDecl,
  FieldDeclNode,
  ForgetFactsSpec,
  ForgetStmt,
  GrantResourceStmt,
  IdentNode,
  ImportDecl,
  InferStmt,
  InlineOverrideNode,
  ItemDecl,
  JoinFactionStmt,
  KnowledgeEntryNode,
  LawDecl,
  LearnStmt,
  LeaveFactionStmt,
  LocationDecl,
  MoveStmt,
  ObserveStmt,
  OverrideStmt,
  LawScope,
  PayoffStmt,
  PersonaDecl,
  PredDecl,
  PredParamNode,
  Program,
  QuantifierBinding,
  RelationDecl,
  RelationInitialEntry,
  RequiresStmt,
  ResourceDecl,
  ResourceInitialEntry,
  RewindKeepSpec,
  RewindStmt,
  SceneDecl,
  SceneStmt,
  SceneTimeline,
  SetRelationStmt,
  SetStmt,
  SetupStmt,
  ShotAnnotationNode,
  SourceAnchorNode,
  TraitDecl,
  TransferResourceStmt,
  TransferStmt,
  TravelEdgeNode,
  TypeAnnotationNode,
  UnmaskStmt,
  WorldDecl,
} from "./ast.js";
import type { Diagnostic } from "./diagnostics.js";
import type { Token, TokenKind } from "./lexer.js";
import { mergeSpans } from "./span.js";
import type { TraitTarget } from "./types.js";

export interface ParseResult {
  program: Program;
  diagnostics: Diagnostic[];
}

function parseDurationMinutes(lexeme: string): number {
  const unit = lexeme.slice(-1);
  const num = Number.parseInt(lexeme.slice(0, -1), 10);
  if (unit === "h") return num * 60;
  if (unit === "d") return num * 1440;
  return num;
}

function parseTimestampMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  const dayMatch = /^D(\d+)\s+(\d{2}):(\d{2})$/.exec(trimmed);
  if (dayMatch) {
    const day = Number.parseInt(dayMatch[1]!, 10);
    const hh = Number.parseInt(dayMatch[2]!, 10);
    const mm = Number.parseInt(dayMatch[3]!, 10);
    if (day < 1 || hh > 23 || mm > 59) return null;
    return (day - 1) * 1440 + hh * 60 + mm;
  }
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(trimmed);
  if (timeMatch) {
    const hh = Number.parseInt(timeMatch[1]!, 10);
    const mm = Number.parseInt(timeMatch[2]!, 10);
    if (hh > 23 || mm > 59) return null;
    return hh * 60 + mm;
  }
  return null;
}

export function parse(
  tokens: Token[],
  source: string,
  file: string,
): ParseResult {
  const diagnostics: Diagnostic[] = [];
  let current = 0;

  const fallbackEof: Token = {
    kind: "EOF",
    lexeme: "",
    span: { file, start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
  };

  const peek = (ahead = 0): Token => {
    if (tokens.length === 0) return fallbackEof;
    const idx = current + ahead;
    if (idx < tokens.length) return tokens[idx]!;
    return tokens[tokens.length - 1]!;
  };

  const sliceSource = (startOffset: number, endOffset: number): string =>
    source.slice(startOffset, endOffset).replace(/\r\n?/g, "\n").trim();

  const previous = (): Token => {
    const idx = Math.max(0, current - 1);
    return tokens[idx]!;
  };

  const isAtEnd = (): boolean => peek().kind === "EOF";

  const advance = (): Token => {
    const tok = peek();
    if (!isAtEnd()) current += 1;
    return tok;
  };

  const check = (kind: TokenKind): boolean => peek().kind === kind;

  const match = (...kinds: TokenKind[]): boolean => {
    for (const k of kinds) {
      if (check(k)) {
        advance();
        return true;
      }
    }
    return false;
  };

  const error = (tok: Token, message: string, hint?: string): void => {
    diagnostics.push({
      code: "ParseError",
      severity: "error",
      message,
      span: tok.span,
      ...(hint ? { hint } : {}),
    });
  };

  const expect = (kind: TokenKind, message: string, hint?: string): Token | null => {
    if (check(kind)) return advance();
    error(peek(), message, hint);
    return null;
  };

  const expectIdent = (context: string): IdentNode | null => {
    if (check("Ident")) {
      const tok = advance();
      return { name: tok.lexeme, span: tok.span };
    }
    error(peek(), `Expected identifier for ${context}, got '${peek().lexeme || "EOF"}'.`);
    return null;
  };

  /**
   * Accepts regular identifiers and contextual keywords that are also valid
   * field/object names (like `location` inside character.state or `world` as root).
   */
  const expectFieldName = (context: string): IdentNode | null => {
    const tok = peek();
    if (
      tok.kind === "Ident" ||
      tok.kind === "KwLocation" ||
      tok.kind === "KwWorld" ||
      tok.kind === "KwPersona"
    ) {
      advance();
      return { name: tok.lexeme, span: tok.span };
    }
    error(tok, `Expected field name for ${context}, got '${tok.lexeme || "EOF"}'.`);
    return null;
  };

  const expectObjectName = (context: string): IdentNode | null => {
    const tok = peek();
    if (tok.kind === "Ident" || tok.kind === "KwWorld") {
      advance();
      return { name: tok.lexeme, span: tok.span };
    }
    error(tok, `Expected object name for ${context}, got '${tok.lexeme || "EOF"}'.`);
    return null;
  };

  const isTopLevelKeyword = (kind: TokenKind): boolean =>
    kind === "KwLocation" ||
    kind === "KwFact" ||
    kind === "KwPersona" ||
    kind === "KwTrait" ||
    kind === "KwPred" ||
    kind === "KwCharacter" ||
    kind === "KwItem" ||
    kind === "KwWorld" ||
    kind === "KwLaw" ||
    kind === "KwAxiom" ||
    kind === "KwScene" ||
    kind === "KwImport" ||
    kind === "KwContinues" ||
    kind === "KwFlashback" ||
    kind === "KwFlashforward";

  const CONTEXTUAL_CUSTOM_FIELD_KEYWORDS = new Set<TokenKind>([
    "KwLocation",
    "KwWorld",
    "KwFact",
    "KwItem",
    "KwLaw",
    "KwScene",
    "KwCharacter",
    "KwTo",
    "KwAs",
    "KwBecause",
    "KwPermanent",
    "KwSet",
    "KwLearn",
    "KwTransfer",
    "KwOverride",
    "KwDialogue",
    "KwAction",
    "KwRequires",
    "KwForall",
    "KwExists",
    "KwWhere",
    "KwCount",
    "KwPred",
    "KwTrait",
    "KwFor",
    "KwAxiom",
    "KwPersona",
    "KwOf",
    "KwAssume",
    "KwUnmask",
    "KwOnce",
    "KwEventually",
    "KwWithin",
    "KwImport",
    "KwContinues",
    "KwFlashback",
    "KwFlashforward",
    "KwBroadcast",
    "KwAllow",
    "KwForget",
    "KwCheckpoint",
    "KwRewind",
    "KwMove",
    "KwObserve",
    "KwAttach",
    "KwDetach",
    "KwDestroy",
  ]);

  const expectCustomFieldName = (context: string): IdentNode | null => {
    const tok = peek();
    if (tok.kind === "Ident" || CONTEXTUAL_CUSTOM_FIELD_KEYWORDS.has(tok.kind)) {
      advance();
      return { name: tok.lexeme, span: tok.span };
    }
    error(tok, `Expected field name for ${context}, got '${tok.lexeme || "EOF"}'.`);
    return null;
  };

  const isTopLevelStart = (): boolean =>
    isTopLevelKeyword(peek().kind) ||
    (peek().kind === "Ident" && peek().lexeme === "event" && peek(1).kind === "KwFact") ||
    (peek().kind === "Ident" && peek().lexeme === "ephemeral" && peek(1).kind === "KwLocation") ||
    (peek().kind === "Ident" && peek().lexeme === "recount" && peek(1).kind === "KwScene") ||
    (peek().kind === "Ident" &&
      (peek().lexeme === "extend" || peek().lexeme === "declare") &&
      (peek(1).kind === "KwLocation" ||
        peek(1).kind === "KwFact" ||
        peek(1).kind === "KwCharacter" ||
        peek(1).kind === "KwItem" ||
        (peek(1).kind === "Ident" &&
          ((peek(1).lexeme === "event" && peek(2).kind === "KwFact") ||
            (peek(1).lexeme === "ephemeral" && peek(2).kind === "KwLocation"))))) ||
    (peek().kind === "Ident" &&
      (peek().lexeme === "relation" ||
        peek().lexeme === "faction" ||
        peek().lexeme === "resource") &&
      peek(1).kind === "Ident" &&
      peek(2).kind === "LBrace");

  const isSceneStmtStart = (tok: Token): boolean =>
    isSceneStmtKeyword(tok.kind) ||
    tok.kind === "At" ||
    (tok.kind === "Ident" &&
      (tok.lexeme === "join" ||
        tok.lexeme === "leave" ||
        tok.lexeme === "consume" ||
        tok.lexeme === "grant" ||
        tok.lexeme === "infer" ||
        tok.lexeme === "deceive" ||
        tok.lexeme === "setup" ||
        tok.lexeme === "payoff"));

  const isSceneStmtKeyword = (kind: TokenKind): boolean =>
    kind === "KwRequires" ||
    kind === "KwSet" ||
    kind === "KwMove" ||
    kind === "KwTransfer" ||
    kind === "KwLearn" ||
    kind === "KwObserve" ||
    kind === "KwAttach" ||
    kind === "KwDetach" ||
    kind === "KwDestroy" ||
    kind === "KwForget" ||
    kind === "KwCheckpoint" ||
    kind === "KwRewind" ||
    kind === "KwBroadcast" ||
    kind === "KwAllow" ||
    kind === "KwAssume" ||
    kind === "KwUnmask" ||
    kind === "KwOverride" ||
    kind === "KwAction" ||
    kind === "KwDialogue";

  const skipOptionalCommas = (): void => {
    while (match("Comma")) {
      // Optional separator
    }
  };

  const synchronizeTopLevel = (): void => {
    while (!isAtEnd()) {
      if (isTopLevelStart()) {
        return;
      }
      advance();
    }
  };

  const skipBalanced = (open: TokenKind, close: TokenKind): void => {
    let depth = 0;
    while (!isAtEnd()) {
      if (check(open)) depth += 1;
      else if (check(close)) {
        depth -= 1;
        advance();
        if (depth <= 0) return;
        continue;
      }
      advance();
    }
  };

  const skipMalformedValue = (): void => {
    if (check("LBracket")) {
      skipBalanced("LBracket", "RBracket");
      return;
    }
    if (check("LBrace")) {
      skipBalanced("LBrace", "RBrace");
      return;
    }
    const before = current;
    parseExpr();
    if (current === before && !isAtEnd() && !check("RBrace") && !isTopLevelStart()) {
      advance();
    }
  };

  const parseTypeAnnotation = (): TypeAnnotationNode | null => {
    const tok = peek();
    if (
      tok.kind === "KwLocation" ||
      tok.kind === "KwCharacter" ||
      tok.kind === "KwItem" ||
      tok.kind === "KwFact" ||
      tok.kind === "KwPersona"
    ) {
      const pascal = tok.lexeme[0]!.toUpperCase() + tok.lexeme.slice(1);
      error(
        tok,
        `Expected type name, got keyword '${tok.lexeme}'.`,
        `Type names are PascalCase; did you mean '${pascal}'?`,
      );
      return null;
    }
    if (tok.kind !== "Ident") {
      error(tok, `Expected type name, got '${tok.lexeme || "EOF"}'.`);
      return null;
    }
    advance();
    let optional = false;
    let endSpan = tok.span;
    if (check("Question")) {
      const q = advance();
      optional = true;
      endSpan = q.span;
    }
    return {
      baseName: tok.lexeme,
      optional,
      span: mergeSpans(tok.span, endSpan),
    };
  };

  const parseFieldDecl = (mutability: "const" | "var"): FieldDeclNode | null => {
    const kw = advance(); // const or var
    const name = expectCustomFieldName(`${mutability} field name`);
    if (!name) return null;
    if (!expect("Colon", `Expected ':' after field name '${name.name}'.`)) return null;
    const typeAnnotation = parseTypeAnnotation();
    if (!typeAnnotation) return null;
    if (!expect("Eq", `Expected '=' and initial value for '${name.name}'.`)) return null;
    const initialValue = parseExpr();
    if (!initialValue) return null;
    return {
      mutability,
      name,
      typeAnnotation,
      initialValue,
      span: mergeSpans(kw.span, initialValue.span),
    };
  };

  // --- Expressions ---
  // Precedence (lowest -> highest):
  // 1. implies (right-associative)
  // 2. ||
  // 3. &&
  // 4. == !=
  // 5. < <= > >=
  // 6. + -
  // 7. * /
  // 8. unary ! -
  // 9. postfix .field [expr]
  // 10. primary

  const parseExpr = (): Expr | null => parseImplies();

  const parseImplies = (): Expr | null => {
    const left = parseOr();
    if (!left) return null;
    if (match("KwImplies")) {
      const right = parseImplies(); // right-associative
      if (!right) return null;
      return {
        kind: "BinaryExpr",
        op: "implies",
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  };

  const parseLeftBinary = (
    next: () => Expr | null,
    ops: Partial<Record<TokenKind, BinaryOp>>,
  ): Expr | null => {
    let left = next();
    if (!left) return null;
    while (true) {
      const op = ops[peek().kind];
      if (!op) break;
      advance();
      const right = next();
      if (!right) return null;
      left = {
        kind: "BinaryExpr",
        op,
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  };

  const parseOr = (): Expr | null => parseLeftBinary(parseAnd, { OrOr: "||" });
  const parseAnd = (): Expr | null => parseLeftBinary(parseEquality, { AndAnd: "&&" });
  const parseEquality = (): Expr | null =>
    parseLeftBinary(parseComparison, { EqEq: "==", BangEq: "!=" });
  const parseComparison = (): Expr | null =>
    parseLeftBinary(parseAdditive, {
      Lt: "<",
      LtEq: "<=",
      Gt: ">",
      GtEq: ">=",
    });
  const parseAdditive = (): Expr | null =>
    parseLeftBinary(parseMultiplicative, { Plus: "+", Minus: "-" });
  const parseMultiplicative = (): Expr | null =>
    parseLeftBinary(parseUnary, { Star: "*", Slash: "/" });

  const parseUnary = (): Expr | null => {
    if (match("Bang")) {
      const opTok = previous();
      const operand = parseUnary();
      if (!operand) return null;
      return {
        kind: "UnaryExpr",
        op: "!",
        operand,
        span: mergeSpans(opTok.span, operand.span),
      };
    }
    if (match("Minus")) {
      const opTok = previous();
      const operand = parseUnary();
      if (!operand) return null;
      return {
        kind: "UnaryExpr",
        op: "-",
        operand,
        span: mergeSpans(opTok.span, operand.span),
      };
    }
    return parsePostfix();
  };

  const parsePostfix = (): Expr | null => {
    let expr = parsePrimary();
    if (!expr) return null;

    while (true) {
      if (match("Dot") || match("QuestionDot")) {
        const optional = previous().kind === "QuestionDot";
        const property = expectCustomFieldName(
          optional ? "property name after '?.'" : "property name after '.'",
        );
        if (!property) return null;
        if (!optional && property.name === "thinks" && match("LParen")) {
          const inner = parseExpr();
          if (!inner) return null;
          const rparen = expect("RParen", "Expected ')' after argument to 'thinks(...)'.");
          if (!rparen) return null;
          if (
            inner.kind !== "IndexExpr" ||
            inner.object.kind !== "MemberExpr" ||
            inner.object.property.name !== "knowledge" ||
            inner.object.optional
          ) {
            error(
              rparen,
              "Invalid argument to '.thinks(...)'.",
              "Syntax: `<Observer>.thinks(<Target>.knowledge[<Fact>])`.",
            );
            return null;
          }
          expr = {
            kind: "ThinksExpr",
            observer: expr,
            target: inner.object.object,
            fact: inner.index,
            span: mergeSpans(expr.span, rparen.span),
          };
          continue;
        }
        expr = {
          kind: "MemberExpr",
          object: expr,
          property,
          optional,
          span: mergeSpans(expr.span, property.span),
        };
      } else if (match("LBracket")) {
        const index = parseExpr();
        if (!index) return null;
        const rbracket = expect("RBracket", "Expected ']' after index expression.");
        if (!rbracket) return null;
        expr = {
          kind: "IndexExpr",
          object: expr,
          index,
          span: mergeSpans(expr.span, rbracket.span),
        };
      } else {
        break;
      }
    }

    return expr;
  };

  const parseQuantifierBindings = (): QuantifierBinding[] | null => {
    const bindings: QuantifierBinding[] = [];
    do {
      const name = expectIdent("quantifier variable");
      if (!name) return null;
      if (!expect("Colon", `Expected ':' after quantifier variable '${name.name}'.`)) {
        return null;
      }
      const domain = expectIdent("quantifier domain");
      if (!domain) return null;
      bindings.push({
        name,
        domain,
        span: mergeSpans(name.span, domain.span),
      });
    } while (match("Comma"));
    return bindings;
  };

  const parsePrimary = (): Expr | null => {
    const tok = peek();
    switch (tok.kind) {
      case "KwTrue":
        advance();
        return { kind: "BoolLit", value: true, span: tok.span };
      case "KwFalse":
        advance();
        return { kind: "BoolLit", value: false, span: tok.span };
      case "KwNull":
        advance();
        return { kind: "NullLit", span: tok.span };
      case "Int":
        advance();
        return { kind: "IntLit", value: Number.parseInt(tok.lexeme, 10), span: tok.span };
      case "Float":
        advance();
        return { kind: "FloatLit", value: Number.parseFloat(tok.lexeme), span: tok.span };
      case "String":
        advance();
        return { kind: "StringLit", value: tok.lexeme, span: tok.span };
      case "KwWorld":
        advance();
        return { kind: "IdentExpr", name: tok.lexeme, span: tok.span };
      case "Ident": {
        advance();
        if (match("LParen")) {
          const args: Expr[] = [];
          if (!check("RParen")) {
            do {
              if (check("RParen")) break;
              const arg = parseExpr();
              if (!arg) return null;
              args.push(arg);
            } while (match("Comma"));
          }
          const rparen = expect("RParen", `Expected ')' after arguments to '${tok.lexeme}'.`);
          if (!rparen) return null;
          return {
            kind: "CallExpr",
            callee: { name: tok.lexeme, span: tok.span },
            args,
            span: mergeSpans(tok.span, rparen.span),
          };
        }
        return { kind: "IdentExpr", name: tok.lexeme, span: tok.span };
      }
      case "KwForall":
      case "KwExists": {
        advance();
        const quantifier = tok.kind === "KwForall" ? "forall" : "exists";
        const bindings = parseQuantifierBindings();
        if (!bindings) return null;
        let filter: Expr | null = null;
        if (match("KwWhere")) {
          filter = parseExpr();
          if (!filter) return null;
        }
        if (
          !expect(
            "FatArrow",
            `Expected '=>' before '${quantifier}' body.`,
            `Syntax: \`${quantifier} x: T => <body>\` or \`${quantifier} x: T where <cond> => <body>\`.`,
          )
        ) {
          return null;
        }

        const body = parseExpr();
        if (!body) return null;
        return {
          kind: "QuantifierExpr",
          quantifier,
          bindings,
          filter,
          body,
          span: mergeSpans(tok.span, body.span),
        };
      }
      case "KwCount": {
        advance();
        if (!expect("LParen", "Expected '(' after 'count'.")) return null;
        const bindings = parseQuantifierBindings();
        if (!bindings) return null;
        let filter: Expr | null = null;
        if (match("KwWhere")) {
          filter = parseExpr();
          if (!filter) return null;
        }
        const rparen = expect("RParen", "Expected ')' to close 'count' expression.");
        if (!rparen) return null;
        return {
          kind: "CountExpr",
          bindings,
          filter,
          span: mergeSpans(tok.span, rparen.span),
        };
      }
      case "KwOnce":
      case "KwEventually": {
        advance();
        const op = tok.kind === "KwOnce" ? "once" : "eventually";
        if (!expect("LParen", `Expected '(' after '${op}'.`, `Syntax: \`${op}(<BoolExpr>)\`.`)) {
          return null;
        }
        const inner = parseExpr();
        if (!inner) return null;
        const rparen = expect("RParen", `Expected ')' to close '${op}' expression.`);
        if (!rparen) return null;
        return {
          kind: "TemporalExpr",
          op,
          expr: inner,
          span: mergeSpans(tok.span, rparen.span),
        };
      }
      case "KwWithin": {
        advance();
        if (
          !expect(
            "LParen",
            "Expected '(' after 'within'.",
            "Syntax: `within(<non-negative Int | Duration>, <BoolExpr>)`.",
          )
        ) {
          return null;
        }
        let steps = 0;
        let durationMinutes: number | undefined;
        let stepsSpan: Token["span"];
        if (check("Duration")) {
          const durTok = advance();
          durationMinutes = parseDurationMinutes(durTok.lexeme);
          stepsSpan = durTok.span;
        } else {
          const stepsTok = expect(
            "Int",
            "Expected non-negative integer or duration literal (e.g. 3 or 30m) as first argument to 'within'.",
            "Syntax: `within(<non-negative Int | Duration>, <BoolExpr>)`.",
          );
          if (!stepsTok) return null;
          steps = Number.parseInt(stepsTok.lexeme, 10);
          stepsSpan = stepsTok.span;
        }
        if (!expect("Comma", "Expected ',' after window in 'within'.")) return null;
        const inner = parseExpr();
        if (!inner) return null;
        const rparen = expect("RParen", "Expected ')' to close 'within' expression.");
        if (!rparen) return null;
        return {
          kind: "WithinExpr",
          steps,
          stepsSpan,
          ...(durationMinutes !== undefined ? { durationMinutes } : {}),
          expr: inner,
          span: mergeSpans(tok.span, rparen.span),
        };
      }
      case "KwPrev": {
        advance();
        if (!expect("Dot", "Expected '.' after 'prev'.", "Use e.g. `prev.world.alarm_active` or `prev.Alice.location`.")) {
          return null;
        }
        if (peek().kind === "KwPrev") {
          const badPrev = peek();
          error(
            badPrev,
            "Nested 'prev.prev.*' is not allowed.",
            "'prev.*' only accesses values from the previous scene snapshot.",
          );
          parsePostfix();
          return null;
        }
        if (peek().kind !== "KwWorld" && peek().kind !== "Ident") {
          error(
            peek(),
            `Expected 'world' or an entity identifier after 'prev.', got '${peek().lexeme || "EOF"}'.`,
            "Use e.g. `prev.world.alarm_active` or `prev.Alice.alive`.",
          );
          return null;
        }
        const target = parsePostfix();
        if (!target) return null;
        return {
          kind: "PrevExpr",
          target,
          span: mergeSpans(tok.span, target.span),
        };
      }
      case "LParen": {
        advance();
        const inner = parseExpr();
        if (!inner) return null;
        const rparen = expect("RParen", "Expected ')' to close parenthesized expression.");
        if (!rparen) return null;
        return { ...inner, span: mergeSpans(tok.span, rparen.span) };
      }
      default:
        error(tok, `Expected expression, got '${tok.lexeme || "EOF"}'.`);
        return null;
    }
  };

  // --- Declarations ---

  const parseLocationDecl = (
    isEphemeral = false,
    prefixSpan?: Token["span"],
  ): LocationDecl | null => {
    const kw = advance();
    const id = expectIdent("location");
    if (!id) return null;

    const adjacent: IdentNode[] = [];
    let adjacentSpan: Token["span"] | null = null;
    const monitors: IdentNode[] = [];
    let monitorsSpan: Token["span"] | null = null;
    const travel: TravelEdgeNode[] = [];
    let travelSpan: Token["span"] | null = null;
    let endSpan = id.span;

    if (match("LBrace")) {
      while (!isAtEnd() && !check("RBrace")) {
        skipOptionalCommas();
        if (check("RBrace") || isTopLevelStart()) break;
        const field = expectFieldName("location field");
        if (!field) {
          advance();
          continue;
        }
        if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;
        if (field.name === "adjacent" || field.name === "monitors") {
          const lbracket = expect("LBracket", `Expected '[' to start '${field.name}' location list.`);
          if (!lbracket) continue;
          const items: IdentNode[] = [];
          while (!isAtEnd() && !check("RBracket")) {
            const locRef = expectIdent(`${field.name} location`);
            if (locRef) items.push(locRef);
            if (!match("Comma")) break;
          }
          const rbracket = expect("RBracket", `Expected ']' to close '${field.name}' location list.`);
          const listSpan = mergeSpans(lbracket.span, rbracket ? rbracket.span : previous().span);
          if (field.name === "adjacent") {
            if (adjacentSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'adjacent' on location '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'adjacent' field is here.", span: adjacentSpan }],
              });
            } else {
              adjacent.push(...items);
              adjacentSpan = listSpan;
            }
          } else {
            if (monitorsSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'monitors' on location '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'monitors' field is here.", span: monitorsSpan }],
              });
            } else {
              monitors.push(...items);
              monitorsSpan = listSpan;
            }
          }
        } else if (field.name === "travel") {
          const lbrace = expect("LBrace", "Expected '{' to start 'travel' duration map.");
          if (!lbrace) continue;
          const edges: TravelEdgeNode[] = [];
          while (!isAtEnd() && !check("RBrace")) {
            skipOptionalCommas();
            if (check("RBrace")) break;
            const target = expectIdent("destination location in 'travel'");
            if (!target) {
              advance();
              continue;
            }
            if (!expect("Colon", `Expected ':' after location '${target.name}' in 'travel'.`)) continue;
            const durTok = expect(
              "Duration",
              `Expected duration literal (e.g. 25m, 1h, 2d) for travel to '${target.name}'.`,
            );
            if (durTok) {
              edges.push({
                target,
                durationMinutes: parseDurationMinutes(durTok.lexeme),
                span: mergeSpans(target.span, durTok.span),
              });
            }
            skipOptionalCommas();
          }
          const rbraceInner = expect("RBrace", "Expected '}' to close 'travel' duration map.");
          const mapSpan = mergeSpans(lbrace.span, rbraceInner ? rbraceInner.span : previous().span);
          if (travelSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'travel' on location '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'travel' field is here.", span: travelSpan }],
            });
          } else {
            travel.push(...edges);
            travelSpan = mapSpan;
          }
        } else {
          diagnostics.push({
            code: "UnknownFieldError",
            severity: "error",
            message: `Unknown field '${field.name}' on location '${id.name}'.`,
            span: field.span,
            hint: "Valid fields on 'location' are 'adjacent = [LocA, LocB]', 'monitors = [LocA, LocB]', and 'travel = { LocB: 25m }'.",
          });
          if (match("LBracket")) {
            while (!isAtEnd() && !check("RBracket")) advance();
            match("RBracket");
          } else {
            skipMalformedValue();
          }
        }
        skipOptionalCommas();
      }
      const rbrace = expect("RBrace", `Expected '}' to close location '${id.name}'.`);
      endSpan = rbrace ? rbrace.span : previous().span;
    }

    return {
      kind: "LocationDecl",
      id,
      ...(isEphemeral ? { isEphemeral: true } : {}),
      adjacent,
      adjacentSpan,
      monitors,
      monitorsSpan,
      ...(travel.length > 0 || travelSpan ? { travel, travelSpan } : {}),
      span: mergeSpans(prefixSpan ?? kw.span, endSpan),
    };
  };

  const parseRelationDecl = (): RelationDecl | null => {
    const kw = advance();
    const id = expectIdent("relation");
    if (!id) return null;
    if (!expect("LBrace", `Expected '{' after relation '${id.name}'.`)) return null;

    let valueType: TypeAnnotationNode | null = null;
    let defaultValue: Expr | null = null;
    let symmetric = false;
    const initial: RelationInitialEntry[] = [];

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      const field = expectFieldName("relation field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;
      if (field.name === "type") {
        valueType = parseTypeAnnotation();
      } else if (field.name === "default") {
        defaultValue = parseExpr();
      } else if (field.name === "symmetric") {
        const valTok = peek();
        if (valTok.kind === "KwTrue" || valTok.kind === "KwFalse") {
          advance();
          symmetric = valTok.kind === "KwTrue";
        } else {
          error(valTok, "Expected 'true' or 'false' for relation 'symmetric' field.");
          advance();
        }
      } else if (field.name === "initial") {
        const lbrace = expect("LBrace", "Expected '{' to start relation 'initial' map.");
        if (!lbrace) continue;
        while (!isAtEnd() && !check("RBrace")) {
          skipOptionalCommas();
          if (check("RBrace")) break;
          const lp = expect("LParen", "Expected '(' before character pair in relation 'initial'.");
          if (!lp) {
            advance();
            continue;
          }
          const from = expectIdent("source character in relation 'initial'");
          if (!expect("Comma", "Expected ',' between characters in relation 'initial' pair.")) continue;
          const to = expectIdent("target character in relation 'initial'");
          expect("RParen", "Expected ')' after character pair in relation 'initial'.");
          if (!expect("Colon", "Expected ':' after character pair in relation 'initial'.")) continue;
          const value = parseExpr();
          if (from && to && value) {
            initial.push({
              from,
              to,
              value,
              span: mergeSpans(lp.span, value.span),
            });
          }
          skipOptionalCommas();
        }
        expect("RBrace", "Expected '}' to close relation 'initial' map.");
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on relation '${id.name}'.`,
          span: field.span,
          hint: "Valid fields on 'relation' are 'type', 'default', 'symmetric', and 'initial'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close relation '${id.name}'.`);
    const span = mergeSpans(kw.span, rbrace ? rbrace.span : previous().span);
    if (!valueType) {
      diagnostics.push({
        code: "MissingRequiredFieldError",
        severity: "error",
        message: `Relation '${id.name}' is missing required field 'type'.`,
        span,
      });
      return null;
    }
    if (!defaultValue) {
      diagnostics.push({
        code: "MissingRequiredFieldError",
        severity: "error",
        message: `Relation '${id.name}' is missing required field 'default'.`,
        span,
      });
      return null;
    }
    return {
      kind: "RelationDecl",
      id,
      valueType,
      defaultValue,
      symmetric,
      initial,
      span,
    };
  };

  const parseFactionDecl = (): FactionDecl | null => {
    const kw = advance();
    const id = expectIdent("faction");
    if (!id) return null;
    if (!expect("LBrace", `Expected '{' after faction '${id.name}'.`)) return null;

    const members: IdentNode[] = [];
    let description: FactionDecl["description"] = null;

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      const field = expectFieldName("faction field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;
      if (field.name === "members") {
        const lbracket = expect("LBracket", "Expected '[' to start faction 'members' list.");
        if (!lbracket) continue;
        while (!isAtEnd() && !check("RBracket")) {
          const m = expectIdent("character in faction 'members'");
          if (m) members.push(m);
          if (!match("Comma")) break;
        }
        expect("RBracket", "Expected ']' to close faction 'members' list.");
      } else if (field.name === "description") {
        const str = expect("String", "Expected string literal for faction 'description'.");
        if (str) description = { value: str.lexeme, span: str.span };
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on faction '${id.name}'.`,
          span: field.span,
          hint: "Valid fields on 'faction' are 'members' and 'description'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close faction '${id.name}'.`);
    return {
      kind: "FactionDecl",
      id,
      members,
      description,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseResourceDecl = (): ResourceDecl | null => {
    const kw = advance();
    const id = expectIdent("resource");
    if (!id) return null;
    if (!expect("LBrace", `Expected '{' after resource '${id.name}'.`)) return null;

    let defaultValue = 0;
    let minValue = 0;
    const initial: ResourceInitialEntry[] = [];

    const parseSignedInt = (context: string): { value: number; span: Token["span"] } | null => {
      let neg = false;
      const startSpan = peek().span;
      if (match("Minus")) neg = true;
      const intTok = expect("Int", `Expected integer literal for ${context}.`);
      if (!intTok) return null;
      const parsed = Number.parseInt(intTok.lexeme, 10);
      return { value: neg ? -parsed : parsed, span: mergeSpans(startSpan, intTok.span) };
    };

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      const field = expectFieldName("resource field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;
      if (field.name === "default") {
        const val = parseSignedInt("resource 'default'");
        if (val) defaultValue = val.value;
      } else if (field.name === "min") {
        const val = parseSignedInt("resource 'min'");
        if (val) minValue = val.value;
      } else if (field.name === "initial") {
        const lbrace = expect("LBrace", "Expected '{' to start resource 'initial' map.");
        if (!lbrace) continue;
        while (!isAtEnd() && !check("RBrace")) {
          skipOptionalCommas();
          if (check("RBrace")) break;
          const owner = expectIdent("character in resource 'initial'");
          if (!owner) {
            advance();
            continue;
          }
          if (!expect("Colon", `Expected ':' after '${owner.name}' in resource 'initial'.`)) continue;
          const amt = parseSignedInt(`resource amount for '${owner.name}'`);
          if (amt) {
            initial.push({
              owner,
              amount: amt.value,
              span: mergeSpans(owner.span, amt.span),
            });
          }
          skipOptionalCommas();
        }
        expect("RBrace", "Expected '}' to close resource 'initial' map.");
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on resource '${id.name}'.`,
          span: field.span,
          hint: "Valid fields on 'resource' are 'default', 'min', and 'initial'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close resource '${id.name}'.`);
    return {
      kind: "ResourceDecl",
      id,
      defaultValue,
      minValue,
      initial,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseFactDecl = (
    isEvent = false,
    prefixSpan?: Token["span"],
    options?: { allowEmptyBody?: boolean },
  ): FactDecl | null => {
    const kw = advance();
    const id = expectIdent("fact");
    if (!id) return null;
    if (options?.allowEmptyBody && !check("LBrace")) {
      return {
        kind: "FactDecl",
        id,
        isEvent,
        truth: null,
        truthSource: "",
        description: null,
        isPublic: null,
        span: mergeSpans(prefixSpan ?? kw.span, id.span),
      };
    }
    if (!expect("LBrace", `Expected '{' after fact '${id.name}'.`)) return null;

    let truth: FactDecl["truth"] = null;
    let truthSource = "";
    let description: FactDecl["description"] = null;
    let isPublic: FactDecl["isPublic"] = null;
    let isCommon: FactDecl["isCommon"] = null;
    let knownBy: FactDecl["knownBy"] = null;
    let keywords: FactDecl["keywords"] = null;

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;

      const field = expectFieldName("fact field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;

      if (field.name === "truth") {
        const startOffset = peek().span.start.offset;
        const parsedTruth = parseExpr();
        if (parsedTruth) {
          if (truth) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'truth' on fact '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'truth' field is here.", span: truth.span }],
            });
          } else {
            truth = parsedTruth;
            truthSource = sliceSource(startOffset, parsedTruth.span.end.offset);
          }
        }
      } else if (field.name === "description") {
        const str = expect("String", "Expected string literal for fact 'description'.");
        if (str) {
          if (description) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'description' on fact '${id.name}'.`,
              span: field.span,
              related: [
                { message: "Previous 'description' field is here.", span: description.span },
              ],
            });
          } else {
            description = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "public") {
        const valTok = peek();
        if (valTok.kind === "KwTrue" || valTok.kind === "KwFalse") {
          advance();
          const val = valTok.kind === "KwTrue";
          if (isPublic) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'public' on fact '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'public' field is here.", span: isPublic.span }],
            });
          } else {
            isPublic = { value: val, span: valTok.span };
          }
        } else {
          error(valTok, `Expected boolean literal ('true' or 'false') for fact 'public' field.`);
          advance();
        }
      } else if (field.name === "common") {
        const valTok = peek();
        if (valTok.kind === "KwTrue" || valTok.kind === "KwFalse") {
          advance();
          const val = valTok.kind === "KwTrue";
          if (isCommon) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'common' on fact '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'common' field is here.", span: isCommon.span }],
            });
          } else {
            isCommon = { value: val, span: valTok.span };
          }
        } else {
          error(valTok, `Expected boolean literal ('true' or 'false') for fact 'common' field.`);
          advance();
        }
      } else if (field.name === "known_by") {
        const lbracket = expect("LBracket", "Expected '[' to start fact 'known_by' list.");
        if (lbracket) {
          const targets: IdentNode[] = [];
          while (!isAtEnd() && !check("RBracket")) {
            const ref = expectIdent("character or trait in fact 'known_by' list");
            if (ref) targets.push(ref);
            if (!match("Comma")) break;
          }
          const rbracket = expect("RBracket", "Expected ']' to close fact 'known_by' list.");
          const listSpan = mergeSpans(lbracket.span, rbracket ? rbracket.span : previous().span);
          if (knownBy) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'known_by' on fact '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'known_by' field is here.", span: knownBy.span }],
            });
          } else {
            knownBy = { targets, span: listSpan };
          }
        }
      } else if (field.name === "keywords") {
        const lbracket = expect("LBracket", "Expected '[' to start fact 'keywords' string list.");
        if (lbracket) {
          const vals: string[] = [];
          while (!isAtEnd() && !check("RBracket")) {
            const s = expect("String", "Expected string literal in fact 'keywords' list.");
            if (s) vals.push(s.lexeme);
            if (!match("Comma")) break;
          }
          const rbracket = expect("RBracket", "Expected ']' to close fact 'keywords' list.");
          const listSpan = mergeSpans(lbracket.span, rbracket ? rbracket.span : previous().span);
          if (keywords) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'keywords' on fact '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'keywords' field is here.", span: keywords.span }],
            });
          } else {
            keywords = { values: vals, span: listSpan };
          }
        }
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on fact '${id.name}'.`,
          span: field.span,
          hint: "Valid fields are 'truth', 'description', 'public', 'common', 'known_by', and 'keywords'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close fact '${id.name}'.`);
    return {
      kind: "FactDecl",
      id,
      isEvent,
      truth,
      truthSource,
      description,
      isPublic,
      ...(isCommon ? { isCommon } : {}),
      ...(knownBy ? { knownBy } : {}),
      ...(keywords ? { keywords } : {}),
      span: mergeSpans(prefixSpan ?? kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parsePersonaDecl = (): PersonaDecl | null => {
    const kw = advance();
    const id = expectIdent("persona");
    if (!id) return null;
    if (!expect("KwOf", `Expected 'of' after persona '${id.name}'.`, "Syntax: `persona <Persona> of <Character> { secret = <Fact> }`.")) {
      return null;
    }
    const character = expectIdent("character in persona declaration");
    if (!character) return null;
    if (!expect("LBrace", `Expected '{' after persona '${id.name} of ${character.name}'.`)) {
      return null;
    }

    let name: PersonaDecl["name"] = null;
    let bio: PersonaDecl["bio"] = null;
    let secret: IdentNode | null = null;

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;

      const field = expectFieldName("persona field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;

      if (field.name === "name") {
        const str = expect("String", "Expected string literal for persona 'name'.");
        if (str) {
          if (name) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'name' on persona '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'name' field is here.", span: name.span }],
            });
          } else {
            name = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "bio") {
        const str = expect("String", "Expected string literal for persona 'bio'.");
        if (str) {
          if (bio) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'bio' on persona '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'bio' field is here.", span: bio.span }],
            });
          } else {
            bio = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "secret") {
        const factId = expectIdent("secret fact on persona");
        if (factId) {
          if (secret) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'secret' on persona '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'secret' field is here.", span: secret.span }],
            });
          } else {
            secret = factId;
          }
        }
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on persona '${id.name}'.`,
          span: field.span,
          hint: "Valid fields are 'name', 'bio', and 'secret'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close persona '${id.name}'.`);
    return {
      kind: "PersonaDecl",
      id,
      character,
      name,
      bio,
      secret,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseKnowledgeMap = (): { entries: KnowledgeEntryNode[]; span: Token["span"] } | null => {
    const lbrace = expect("LBrace", "Expected '{' for knowledge map.");
    if (!lbrace) return null;
    const entries: KnowledgeEntryNode[] = [];

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace")) break;
      const fact = expectIdent("fact name in knowledge map");
      if (!fact) {
        advance();
        continue;
      }
      if (!expect("Colon", `Expected ':' after fact '${fact.name}'.`)) continue;
      const state = expectIdent("epistemic state in knowledge map");
      if (!state) continue;
      entries.push({
        fact,
        state,
        span: mergeSpans(fact.span, state.span),
      });
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", "Expected '}' to close knowledge map.");
    return {
      entries,
      span: mergeSpans(lbrace.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseCharacterState = (): CharacterStateBlockNode | null => {
    const kw = advance(); // 'state'
    if (!expect("LBrace", "Expected '{' after 'state'.")) return null;

    const builtIns: CharacterStateFieldNode[] = [];
    let knowledge: KnowledgeEntryNode[] | null = null;
    let knowledgeSpan: Token["span"] | null = null;
    let beliefs: BeliefEntryNode[] | null = null;
    let beliefsSpan: Token["span"] | null = null;
    const customVars: FieldDeclNode[] = [];

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (
        check("RBrace") ||
        (isTopLevelStart() && peek(1).kind !== "Eq")
      ) {
        break;
      }

      if (check("KwVar")) {
        const field = parseFieldDecl("var");
        if (field) customVars.push(field);
        skipOptionalCommas();
        continue;
      }

      if (check("KwConst")) {
        const bad = peek();
        error(
          bad,
          "'const' fields must be declared outside the 'state' block.",
          "Move this 'const' declaration directly inside the 'character' block.",
        );
        parseFieldDecl("const");
        skipOptionalCommas();
        continue;
      }

      const field = expectCustomFieldName("character state field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;

      if (field.name === "knowledge") {
        const parsedMap = parseKnowledgeMap();
        if (parsedMap) {
          if (knowledgeSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: "Duplicate 'knowledge' block in character 'state'.",
              span: field.span,
              related: [{ message: "Previous 'knowledge' block is here.", span: knowledgeSpan }],
            });
          } else {
            knowledge = parsedMap.entries;
            knowledgeSpan = mergeSpans(field.span, parsedMap.span);
          }
        }
      } else if (field.name === "beliefs") {
        const lbrace = expect("LBrace", "Expected '{' to start 'beliefs' map.");
        if (!lbrace) continue;
        const entries: BeliefEntryNode[] = [];
        while (!isAtEnd() && !check("RBrace")) {
          skipOptionalCommas();
          if (check("RBrace")) break;
          const targetId = expectIdent("target character in 'beliefs'");
          if (!targetId) {
            advance();
            continue;
          }
          if (!expect("Colon", `Expected ':' after '${targetId.name}' in 'beliefs'.`)) continue;
          const innerOpen = expect("LBrace", `Expected '{' for belief map of '${targetId.name}'.`);
          if (!innerOpen) continue;
          while (!isAtEnd() && !check("RBrace")) {
            skipOptionalCommas();
            if (check("RBrace")) break;
            const factId = expectIdent("fact in 'beliefs'");
            if (!factId) {
              advance();
              continue;
            }
            if (!expect("Colon", `Expected ':' after fact '${factId.name}' in 'beliefs'.`)) continue;
            const stateId = expectIdent("epistemic state in 'beliefs'");
            if (stateId) {
              entries.push({
                target: targetId,
                fact: factId,
                state: stateId,
                span: mergeSpans(factId.span, stateId.span),
              });
            }
            skipOptionalCommas();
          }
          expect("RBrace", `Expected '}' to close belief map for '${targetId.name}'.`);
          skipOptionalCommas();
        }
        const rb = expect("RBrace", "Expected '}' to close 'beliefs' map.");
        const mapSpan = mergeSpans(lbrace.span, rb ? rb.span : previous().span);
        if (beliefsSpan) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: "Duplicate 'beliefs' block in character 'state'.",
            span: field.span,
            related: [{ message: "Previous 'beliefs' block is here.", span: beliefsSpan }],
          });
        } else {
          beliefs = entries;
          beliefsSpan = mapSpan;
        }
      } else {
        const value = parseExpr();
        if (value) {
          builtIns.push({
            name: field,
            value,
            span: mergeSpans(field.span, value.span),
          });
        }
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", "Expected '}' to close 'state' block.");
    return {
      builtIns,
      knowledge,
      knowledgeSpan,
      ...(beliefs !== null ? { beliefs, beliefsSpan } : {}),
      customVars,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseTraitList = (): IdentNode[] | null => {
    const traits: IdentNode[] = [];
    if (!match("Colon")) return traits;
    do {
      if (check("LBrace")) break;
      const tr = expectIdent("trait name");
      if (!tr) return null;
      traits.push(tr);
    } while (match("Comma"));
    return traits;
  };

  const parseTraitDecl = (): TraitDecl | null => {
    const kw = advance();
    const id = expectIdent("trait");
    if (!id) return null;

    let target: TraitTarget = "any";
    if (match("KwFor")) {
      if (match("KwCharacter")) {
        target = "character";
      } else if (match("KwItem")) {
        target = "item";
      } else {
        error(
          peek(),
          `Expected 'character' or 'item' after 'for' in trait '${id.name}', got '${peek().lexeme || "EOF"}'.`,
          "Syntax: `trait <Name> [for character | item] { ... }`.",
        );
        return null;
      }
    }

    if (!expect("LBrace", `Expected '{' after trait '${id.name}'.`)) return null;

    const fields: FieldDeclNode[] = [];
    let knowledge: KnowledgeEntryNode[] | null = null;
    let knowledgeSpan: Token["span"] | null = null;
    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      if (check("KwConst")) {
        const field = parseFieldDecl("const");
        if (field) fields.push(field);
      } else if (check("KwVar")) {
        const field = parseFieldDecl("var");
        if (field) fields.push(field);
      } else if (check("Ident") && peek().lexeme === "knowledge") {
        const kField = advance();
        if (!expect("Eq", "Expected '=' after 'knowledge'.")) continue;
        const parsedMap = parseKnowledgeMap();
        if (parsedMap) {
          if (knowledgeSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate 'knowledge' block on trait '${id.name}'.`,
              span: kField.span,
              related: [{ message: "Previous 'knowledge' block is here.", span: knowledgeSpan }],
            });
          } else {
            knowledge = parsedMap.entries;
            knowledgeSpan = mergeSpans(kField.span, parsedMap.span);
          }
        }
      } else {
        error(
          peek(),
          `Expected 'const', 'var', or 'knowledge' declaration inside trait '${id.name}', got '${peek().lexeme || "EOF"}'.`,
          "Declare trait fields with `const <name>: <Type> = <default>`, `var <name>: <Type> = <default>`, or `knowledge = { <Fact>: <Epistemic> }`.",
        );
        advance();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close trait '${id.name}'.`);
    return {
      kind: "TraitDecl",
      id,
      target,
      fields,
      ...(knowledge ? { knowledge, knowledgeSpan } : {}),
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parsePredDecl = (): PredDecl | null => {
    const kw = advance();
    const id = expectIdent("predicate");
    if (!id) return null;
    if (!expect("LParen", `Expected '(' after pred '${id.name}'.`)) return null;

    const params: PredParamNode[] = [];
    if (!check("RParen")) {
      do {
        if (check("RParen")) break;
        const name = expectIdent("predicate parameter");
        if (!name) return null;
        if (!expect("Colon", `Expected ':' after parameter '${name.name}'.`)) return null;
        const typeAnnotation = parseTypeAnnotation();
        if (!typeAnnotation) return null;
        params.push({
          name,
          typeAnnotation,
          span: mergeSpans(name.span, typeAnnotation.span),
        });
      } while (match("Comma"));
    }

    if (!expect("RParen", `Expected ')' after parameters of pred '${id.name}'.`)) return null;
    if (!expect("Eq", `Expected '=' before body of pred '${id.name}'.`)) return null;

    const startOffset = peek().span.start.offset;
    const body = parseExpr();
    if (!body) return null;
    const bodySource = sliceSource(startOffset, body.span.end.offset);

    return {
      kind: "PredDecl",
      id,
      params,
      body,
      bodySource,
      span: mergeSpans(kw.span, body.span),
    };
  };

  const parseCharacterDecl = (options?: {
    allowEmptyBody?: boolean;
    prefixSpan?: Token["span"];
  }): CharacterDecl | null => {
    const kw = advance();
    const id = expectIdent("character");
    if (!id) return null;
    const traits = parseTraitList();
    if (!traits) return null;
    const headerEnd = traits.length > 0 ? traits[traits.length - 1]!.span : id.span;
    if (options?.allowEmptyBody && !check("LBrace")) {
      return {
        kind: "CharacterDecl",
        id,
        traits,
        name: null,
        bio: null,
        arc: null,
        goal: null,
        constFields: [],
        constOverrides: [],
        state: null,
        span: mergeSpans(options.prefixSpan ?? kw.span, headerEnd),
      };
    }
    if (!expect("LBrace", `Expected '{' after character '${id.name}'.`)) return null;

    let name: CharacterDecl["name"] = null;
    let bio: CharacterDecl["bio"] = null;
    let arc: CharacterDecl["arc"] = null;
    let goal: CharacterDecl["goal"] = null;
    const constFields: FieldDeclNode[] = [];
    const constOverrides: CharacterStateFieldNode[] = [];
    let state: CharacterStateBlockNode | null = null;

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || (isTopLevelStart() && peek(1).kind !== "Eq")) break;

      if (check("KwConst")) {
        const field = parseFieldDecl("const");
        if (field) constFields.push(field);
        skipOptionalCommas();
        continue;
      }

      if (check("KwVar")) {
        const bad = peek();
        error(
          bad,
          "'var' fields must be declared inside the 'state { ... }' block.",
          "Wrap mutable character fields inside `state { ... }`.",
        );
        parseFieldDecl("var");
        skipOptionalCommas();
        continue;
      }

      if (check("Ident") && peek().lexeme === "state" && peek(1).kind === "LBrace") {
        const parsedState = parseCharacterState();
        if (parsedState) {
          if (state) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate 'state' block on character '${id.name}'.`,
              span: parsedState.span,
              related: [{ message: "Previous 'state' block is here.", span: state.span }],
            });
          } else {
            state = parsedState;
          }
        }
        skipOptionalCommas();
        continue;
      }

      const field = expectCustomFieldName("character metadata or trait field");
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;

      if (field.name === "name") {
        const str = expect("String", "Expected string literal for character 'name'.");
        if (str) {
          if (name) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'name' on character '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'name' field is here.", span: name.span }],
            });
          } else {
            name = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "bio") {
        const str = expect("String", "Expected string literal for character 'bio'.");
        if (str) {
          if (bio) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'bio' on character '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'bio' field is here.", span: bio.span }],
            });
          } else {
            bio = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "arc") {
        const str = expect("String", "Expected string literal for character 'arc'.");
        if (str) {
          if (arc) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'arc' on character '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'arc' field is here.", span: arc.span }],
            });
          } else {
            arc = { value: str.lexeme, span: str.span };
          }
        }
      } else if (field.name === "goal") {
        const str = expect("String", "Expected string literal for character 'goal'.");
        if (str) {
          if (goal) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'goal' on character '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'goal' field is here.", span: goal.span }],
            });
          } else {
            goal = { value: str.lexeme, span: str.span };
          }
        }
      } else {
        const value = parseExpr();
        if (value) {
          constOverrides.push({
            name: field,
            value,
            span: mergeSpans(field.span, value.span),
          });
        }
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close character '${id.name}'.`);
    return {
      kind: "CharacterDecl",
      id,
      traits,
      name,
      bio,
      ...(arc ? { arc } : {}),
      goal,
      constFields,
      constOverrides,
      state,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseItemDecl = (): ItemDecl | null => {
    const kw = advance();
    const id = expectIdent("item");
    if (!id) return null;
    const traits = parseTraitList();
    if (!traits) return null;

    let owner: IdentNode | null = null;
    let ownerIsExplicitNull = false;
    let ownerSpan: Token["span"] | null = null;
    let ownerDeclared = false;
    let container: IdentNode | null = null;
    let containerIsExplicitNull = false;
    let containerSpan: Token["span"] | null = null;
    let containerDeclared = false;
    let location: IdentNode | null = null;
    let locationIsExplicitNull = false;
    let locationSpan: Token["span"] | null = null;
    let locationDeclared = false;
    let secret: ItemDecl["secret"] = null;
    let name: ItemDecl["name"] = null;
    let keywords: ItemDecl["keywords"] = null;
    const fieldOverrides: CharacterStateFieldNode[] = [];
    let endSpan = traits.length > 0 ? traits[traits.length - 1]!.span : id.span;

    if (match("LBrace")) {
      while (!isAtEnd() && !check("RBrace")) {
        skipOptionalCommas();
        if (
        check("RBrace") ||
        (isTopLevelStart() && peek(1).kind !== "Eq")
      ) {
        break;
      }
        const field = expectCustomFieldName("item field");
        if (!field) {
          advance();
          continue;
        }
        if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;
        if (field.name === "owner") {
          let parsedOwner: IdentNode | null = null;
          let parsedIsNull = false;
          let parsedSpan: Token["span"] | null = null;
          if (match("KwNull")) {
            parsedOwner = null;
            parsedIsNull = true;
            parsedSpan = previous().span;
          } else {
            const ownerId = expectIdent("item owner");
            if (ownerId) {
              parsedOwner = ownerId;
              parsedIsNull = false;
              parsedSpan = ownerId.span;
            }
          }
          if (parsedSpan) {
            if (ownerDeclared && ownerSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'owner' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'owner' field is here.", span: ownerSpan }],
              });
            } else {
              owner = parsedOwner;
              ownerIsExplicitNull = parsedIsNull;
              ownerSpan = parsedSpan;
              ownerDeclared = true;
            }
          }
        } else if (field.name === "container") {
          let parsedContainer: IdentNode | null = null;
          let parsedIsNull = false;
          let parsedSpan: Token["span"] | null = null;
          if (match("KwNull")) {
            parsedContainer = null;
            parsedIsNull = true;
            parsedSpan = previous().span;
          } else {
            const contId = expectIdent("item container");
            if (contId) {
              parsedContainer = contId;
              parsedIsNull = false;
              parsedSpan = contId.span;
            }
          }
          if (parsedSpan) {
            if (containerDeclared && containerSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'container' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'container' field is here.", span: containerSpan }],
              });
            } else {
              container = parsedContainer;
              containerIsExplicitNull = parsedIsNull;
              containerSpan = parsedSpan;
              containerDeclared = true;
            }
          }
        } else if (field.name === "secret") {
          const valTok = peek();
          if (valTok.kind === "KwTrue" || valTok.kind === "KwFalse") {
            advance();
            if (secret) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'secret' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'secret' field is here.", span: secret.span }],
              });
            } else {
              secret = { kind: "bool", value: valTok.kind === "KwTrue", span: valTok.span };
            }
          } else if (valTok.kind === "Ident") {
            advance();
            const factRef: IdentNode = { name: valTok.lexeme, span: valTok.span };
            if (secret) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'secret' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'secret' field is here.", span: secret.span }],
              });
            } else {
              secret = { kind: "fact", fact: factRef, span: valTok.span };
            }
          } else {
            error(valTok, `Expected boolean literal or Fact identifier for item 'secret' field.`);
            advance();
          }
        } else if (field.name === "name") {
          const str = expect("String", "Expected string literal for item 'name'.");
          if (str) {
            if (name) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'name' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'name' field is here.", span: name.span }],
              });
            } else {
              name = { value: str.lexeme, span: str.span };
            }
          }
        } else if (field.name === "keywords") {
          const lbracket = expect("LBracket", "Expected '[' to start item 'keywords' string list.");
          if (lbracket) {
            const vals: string[] = [];
            while (!isAtEnd() && !check("RBracket")) {
              const s = expect("String", "Expected string literal in item 'keywords' list.");
              if (s) vals.push(s.lexeme);
              if (!match("Comma")) break;
            }
            const rbracket = expect("RBracket", "Expected ']' to close item 'keywords' list.");
            const listSpan = mergeSpans(lbracket.span, rbracket ? rbracket.span : previous().span);
            if (keywords) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'keywords' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'keywords' field is here.", span: keywords.span }],
              });
            } else {
              keywords = { values: vals, span: listSpan };
            }
          }
        } else if (field.name === "location") {
          let parsedLoc: IdentNode | null = null;
          let parsedIsNull = false;
          let parsedSpan: Token["span"] | null = null;
          if (match("KwNull")) {
            parsedLoc = null;
            parsedIsNull = true;
            parsedSpan = previous().span;
          } else {
            const locId = expectIdent("item location");
            if (locId) {
              parsedLoc = locId;
              parsedIsNull = false;
              parsedSpan = locId.span;
            }
          }
          if (parsedSpan) {
            if (locationDeclared && locationSpan) {
              diagnostics.push({
                code: "DuplicateSymbolError",
                severity: "error",
                message: `Duplicate field 'location' on item '${id.name}'.`,
                span: field.span,
                related: [{ message: "Previous 'location' field is here.", span: locationSpan }],
              });
            } else {
              location = parsedLoc;
              locationIsExplicitNull = parsedIsNull;
              locationSpan = parsedSpan;
              locationDeclared = true;
            }
          }
        } else {
          const value = parseExpr();
          if (value) {
            fieldOverrides.push({
              name: field,
              value,
              span: mergeSpans(field.span, value.span),
            });
          }
        }
        skipOptionalCommas();
      }
      const rbrace = expect("RBrace", `Expected '}' to close item '${id.name}'.`);
      endSpan = rbrace ? rbrace.span : previous().span;
    }

    return {
      kind: "ItemDecl",
      id,
      traits,
      owner,
      ownerIsExplicitNull,
      ownerSpan,
      container,
      containerIsExplicitNull,
      containerSpan,
      containerDeclared,
      location,
      locationIsExplicitNull,
      locationSpan,
      secret,
      ...(name ? { name } : {}),
      ...(keywords ? { keywords } : {}),
      fieldOverrides,
      span: mergeSpans(kw.span, endSpan),
    };
  };

  const parseWorldDecl = (): WorldDecl | null => {
    const kw = advance();
    if (!expect("LBrace", "Expected '{' after 'world'.")) return null;
    const vars: FieldDeclNode[] = [];

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      if (check("KwVar")) {
        const field = parseFieldDecl("var");
        if (field) vars.push(field);
      } else {
        error(
          peek(),
          `Expected 'var' declaration inside 'world' block, got '${peek().lexeme || "EOF"}'.`,
          "Declare global state with `var <name>: <Type> = <value>`.",
        );
        advance();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", "Expected '}' to close 'world' block.");
    return {
      kind: "WorldDecl",
      vars,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseLawDecl = (isAxiom: boolean): LawDecl | null => {
    const kw = advance();
    const kindLabel = isAxiom ? "axiom" : "law";
    const id = expectIdent(kindLabel);
    if (!id) return null;
    let scope: LawScope = "scene";
    let scopeSpan: Token["span"] | null = null;
    if (peek().kind === "Ident" && peek().lexeme === "on") {
      advance();
      const sTok = peek();
      if (sTok.kind === "KwScene") {
        advance();
        scope = "scene";
        scopeSpan = sTok.span;
      } else if (sTok.kind === "Ident" && sTok.lexeme === "step") {
        advance();
        scope = "step";
        scopeSpan = sTok.span;
      } else if (sTok.kind === "Ident" && sTok.lexeme === "series") {
        advance();
        scope = "series";
        scopeSpan = sTok.span;
      } else {
        error(
          sTok,
          `Invalid scope '${sTok.lexeme || "EOF"}' after 'on' in ${kindLabel} '${id.name}'.`,
          "Valid scopes are 'on step', 'on scene', and 'on series'.",
        );
        if (!check("LBrace") && !isAtEnd()) advance();
      }
    }
    if (!expect("LBrace", `Expected '{' after ${kindLabel} '${id.name}'.`)) return null;

    let rule: Expr | null = null;
    let ruleSource = "";
    let description: LawDecl["description"] = null;

    while (!isAtEnd() && !check("RBrace")) {
      skipOptionalCommas();
      if (check("RBrace") || isTopLevelStart()) break;
      const field = expectFieldName(`${kindLabel} field`);
      if (!field) {
        advance();
        continue;
      }
      if (!expect("Eq", `Expected '=' after '${field.name}'.`)) continue;

      if (field.name === "rule") {
        const startOffset = peek().span.start.offset;
        const parsedRule = parseExpr();
        if (parsedRule) {
          if (rule) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'rule' on ${kindLabel} '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'rule' field is here.", span: rule.span }],
            });
          } else {
            rule = parsedRule;
            ruleSource = sliceSource(startOffset, parsedRule.span.end.offset);
          }
        }
      } else if (field.name === "scope") {
        const tok = peek();
        let parsedScope: LawScope | null = null;
        if (tok.kind === "KwScene") {
          advance();
          parsedScope = "scene";
        } else if (tok.kind === "Ident" && tok.lexeme === "step") {
          advance();
          parsedScope = "step";
        } else if (tok.kind === "Ident" && tok.lexeme === "series") {
          advance();
          parsedScope = "series";
        } else {
          error(
            tok,
            `Invalid scope '${tok.lexeme || "EOF"}' on ${kindLabel} '${id.name}'.`,
            "Valid scopes are 'step', 'scene', and 'series'.",
          );
          advance();
        }
        if (parsedScope) {
          if (scopeSpan) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'scope' on ${kindLabel} '${id.name}'.`,
              span: field.span,
              related: [{ message: "Previous 'scope' field is here.", span: scopeSpan }],
            });
          } else {
            scope = parsedScope;
            scopeSpan = tok.span;
          }
        }
      } else if (field.name === "description") {
        const str = expect("String", `Expected string literal for ${kindLabel} 'description'.`);
        if (str) {
          if (description) {
            diagnostics.push({
              code: "DuplicateSymbolError",
              severity: "error",
              message: `Duplicate field 'description' on ${kindLabel} '${id.name}'.`,
              span: field.span,
              related: [
                { message: "Previous 'description' field is here.", span: description.span },
              ],
            });
          } else {
            description = { value: str.lexeme, span: str.span };
          }
        }
      } else {
        diagnostics.push({
          code: "UnknownFieldError",
          severity: "error",
          message: `Unknown field '${field.name}' on ${kindLabel} '${id.name}'.`,
          span: field.span,
          hint: "Valid fields are 'rule', 'description', and 'scope'.",
        });
        skipMalformedValue();
      }
      skipOptionalCommas();
    }

    const rbrace = expect("RBrace", `Expected '}' to close ${kindLabel} '${id.name}'.`);
    return {
      kind: "LawDecl",
      id,
      isAxiom,
      scope,
      scopeSpan,
      explicitScope: scopeSpan !== null,
      rule,
      ruleSource,
      description,
      span: mergeSpans(kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseOptionalInlineOverride = (): InlineOverrideNode | null => {
    if (!check("KwOverride") || peek(1).kind !== "KwBecause") {
      return null;
    }
    const ovTok = advance(); // 'override'
    advance(); // 'because'
    const reasonTok = expect("String", "Expected justification string after 'override because'.");
    if (!reasonTok) return null;
    return {
      reason: reasonTok.lexeme,
      reasonSpan: reasonTok.span,
      span: mergeSpans(ovTok.span, reasonTok.span),
    };
  };

  const parseShotAnnotation = (): ShotAnnotationNode | null => {
    const atTok = advance(); // '@'
    const shotKw = peek();
    if (shotKw.kind !== "Ident" || shotKw.lexeme !== "shot") {
      error(shotKw, `Expected 'shot' after '@', got '${shotKw.lexeme || "EOF"}'.`);
      return null;
    }
    advance(); // 'shot'
    const typeTok = expectIdent("shot type after '@shot'");
    if (!typeTok) return null;

    let target: IdentNode | undefined;
    let angle: string | undefined;
    let mood: string | undefined;
    let note: string | undefined;
    let endSpan = typeTok.span;

    while (peek().kind === "Ident") {
      const mod = peek().lexeme;
      if (mod === "on") {
        advance();
        const t = expectIdent("target after '@shot ... on'");
        if (!t) break;
        target = t;
        endSpan = t.span;
      } else if (mod === "angle") {
        advance();
        const s = expect("String", "Expected string literal after 'angle'.");
        if (!s) break;
        angle = s.lexeme;
        endSpan = s.span;
      } else if (mod === "mood") {
        advance();
        const s = expect("String", "Expected string literal after 'mood'.");
        if (!s) break;
        mood = s.lexeme;
        endSpan = s.span;
      } else if (mod === "note") {
        advance();
        const s = expect("String", "Expected string literal after 'note'.");
        if (!s) break;
        note = s.lexeme;
        endSpan = s.span;
      } else {
        break;
      }
    }

    return {
      shotType: typeTok.name,
      ...(target ? { target } : {}),
      ...(angle !== undefined ? { angle } : {}),
      ...(mood !== undefined ? { mood } : {}),
      ...(note !== undefined ? { note } : {}),
      span: mergeSpans(atTok.span, endSpan),
    };
  };

  const parseSceneStmt = (): SceneStmt | null => {
    let shot: ShotAnnotationNode | undefined;
    if (peek().kind === "At" && peek(1).kind === "Ident" && peek(1).lexeme === "shot") {
      const parsedShot = parseShotAnnotation();
      if (!parsedShot) return null;
      shot = parsedShot;
      if (isAtEnd() || check("RBrace") || isTopLevelStart()) {
        error(
          peek(),
          "Expected a scene statement after '@shot' annotation.",
          "Place '@shot ...' immediately before 'action', 'dialogue', 'move', 'transfer', etc.",
        );
        return null;
      }
    }
    const inner = parseSceneStmtInner();
    if (inner && shot) {
      inner.shot = shot;
    }
    return inner;
  };

  const parseSceneStmtInner = (): SceneStmt | null => {
    const tok = peek();
    switch (tok.kind) {
      case "KwRequires": {
        advance();
        const startOffset = peek().span.start.offset;
        const expr = parseExpr();
        if (!expr) return null;
        const exprSource = sliceSource(startOffset, expr.span.end.offset);
        const stmt: RequiresStmt = {
          kind: "RequiresStmt",
          expr,
          exprSource,
          span: mergeSpans(tok.span, expr.span),
        };
        return stmt;
      }
      case "KwSet": {
        advance();
        if (match("LBracket")) {
          const objects: IdentNode[] = [];
          while (!isAtEnd() && !check("RBracket")) {
            const objId = expectObjectName("target object in batch 'set'");
            if (objId) objects.push(objId);
            if (!match("Comma")) break;
          }
          if (!expect("RBracket", "Expected ']' to close batch 'set' target list.")) return null;
          if (!expect("Dot", "Expected '.' after batch 'set' target list.")) return null;
          const field = expectCustomFieldName("target field in batch 'set'");
          if (!field) return null;
          if (!expect("Eq", `Expected '=' after '.${field.name}' in batch 'set'.`)) return null;
          const value = parseExpr();
          if (!value) return null;
          let actor: IdentNode | undefined;
          let endSpan = value.span;
          if (peek().kind === "Ident" && peek().lexeme === "by") {
            advance();
            const parsedActor = expectIdent("actor character or persona after 'by'");
            if (!parsedActor) return null;
            actor = parsedActor;
            endSpan = parsedActor.span;
          }
          const stmt: BatchSetStmt = {
            kind: "BatchSetStmt",
            objects,
            field,
            value,
            ...(actor ? { actor } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        const object = expectObjectName("target object in 'set'");
        if (!object) return null;
        if (match("LParen")) {
          const from = expectIdent("source character in relation 'set'");
          if (!from) return null;
          if (!expect("Comma", `Expected ',' after '${from.name}' in relation 'set'.`)) return null;
          const to = expectIdent("target character in relation 'set'");
          if (!to) return null;
          if (!expect("RParen", `Expected ')' after '${to.name}' in relation 'set'.`)) return null;
          if (!expect("Eq", `Expected '=' after '${object.name}(${from.name}, ${to.name})'.`)) return null;
          const value = parseExpr();
          if (!value) return null;
          let actor: IdentNode | undefined;
          let endSpan = value.span;
          if (peek().kind === "Ident" && peek().lexeme === "by") {
            advance();
            const parsedActor = expectIdent("actor character or persona after 'by'");
            if (!parsedActor) return null;
            actor = parsedActor;
            endSpan = parsedActor.span;
          }
          const stmt: SetRelationStmt = {
            kind: "SetRelationStmt",
            relation: object,
            from,
            to,
            value,
            ...(actor ? { actor } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        if (!expect("Dot", `Expected '.' after '${object.name}' in 'set' statement.`)) return null;
        const field = expectCustomFieldName("target field in 'set'");
        if (!field) return null;
        if (!expect("Eq", `Expected '=' after '${object.name}.${field.name}'.`)) return null;
        const value = parseExpr();
        if (!value) return null;
        let actor: IdentNode | undefined;
        let endSpan = value.span;
        if (peek().kind === "Ident" && peek().lexeme === "by") {
          advance();
          const parsedActor = expectIdent("actor character or persona after 'by'");
          if (!parsedActor) return null;
          actor = parsedActor;
          endSpan = parsedActor.span;
        }
        const stmt: SetStmt = {
          kind: "SetStmt",
          target: { object, field, span: mergeSpans(object.span, field.span) },
          value,
          ...(actor ? { actor } : {}),
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwMove": {
        advance();
        const characters: IdentNode[] = [];
        if (match("LBracket")) {
          while (!isAtEnd() && !check("RBracket")) {
            const cId = expectIdent("character in 'move'");
            if (cId) characters.push(cId);
            if (!match("Comma")) break;
          }
          if (!expect("RBracket", "Expected ']' to close 'move' character list.")) return null;
        } else {
          const cId = expectIdent("character in 'move'");
          if (!cId) return null;
          characters.push(cId);
        }
        if (!expect("KwTo", "Expected 'to' in 'move' statement.", "Syntax: `move [Char1, Char2] to <Location | null>`.")) {
          return null;
        }
        let to: IdentNode | null = null;
        let toSpan: Token["span"];
        if (match("KwNull")) {
          to = null;
          toSpan = previous().span;
        } else {
          const locId = expectIdent("destination location in 'move'");
          if (!locId) return null;
          to = locId;
          toSpan = locId.span;
        }
        const stmt: MoveStmt = {
          kind: "MoveStmt",
          characters,
          to,
          toSpan,
          span: mergeSpans(tok.span, toSpan),
        };
        return stmt;
      }
      case "KwTransfer": {
        advance();
        if (peek().kind === "Ident" && peek(1).kind === "KwTo") {
          const item = expectIdent("item in 'transfer'");
          if (!item) return null;
          if (!expect("KwTo", "Expected 'to' in 'transfer' statement.", "Syntax: `transfer <Item> to <Character | Item | null>`.")) {
            return null;
          }
          let to: IdentNode | null = null;
          let toSpan: Token["span"];
          if (match("KwNull")) {
            to = null;
            toSpan = previous().span;
          } else {
            const targetId = expectIdent("recipient character or container item in 'transfer'");
            if (!targetId) return null;
            to = targetId;
            toSpan = targetId.span;
          }
          const inlineOverride = parseOptionalInlineOverride();
          const stmt: TransferStmt = {
            kind: "TransferStmt",
            item,
            to,
            toSpan,
            ...(inlineOverride ? { inlineOverride } : {}),
            span: mergeSpans(tok.span, inlineOverride ? inlineOverride.span : toSpan),
          };
          return stmt;
        }
        const amount = parseExpr();
        if (!amount) return null;
        const resource = expectIdent("resource name in 'transfer'");
        if (!resource) return null;
        if (peek().kind !== "Ident" || peek().lexeme !== "from") {
          error(peek(), "Expected 'from' in resource 'transfer' statement.", "Syntax: `transfer <amount> <Resource> from <CharA> to <CharB>`.");
          return null;
        }
        advance();
        const from = expectIdent("source character in resource 'transfer'");
        if (!from) return null;
        if (!expect("KwTo", "Expected 'to' in resource 'transfer' statement.", "Syntax: `transfer <amount> <Resource> from <CharA> to <CharB>`.")) {
          return null;
        }
        const to = expectIdent("recipient character in resource 'transfer'");
        if (!to) return null;
        const inlineOverride = parseOptionalInlineOverride();
        const stmt: TransferResourceStmt = {
          kind: "TransferResourceStmt",
          amount,
          resource,
          from,
          to,
          ...(inlineOverride ? { inlineOverride } : {}),
          span: mergeSpans(tok.span, inlineOverride ? inlineOverride.span : to.span),
        };
        return stmt;
      }
      case "KwLearn": {
        advance();
        const character = expectIdent("character in 'learn'");
        if (!character) return null;
        const fact = expectIdent("fact in 'learn'");
        if (!fact) return null;
        if (!expect("KwAs", "Expected 'as' in 'learn' statement.", "Syntax: `learn <Character> <Fact> as <Epistemic> [from <Source> [via \"<channel>\"]]`.")) {
          return null;
        }
        const state = expectIdent("epistemic state in 'learn'");
        if (!state) return null;
        let learnSource: IdentNode | undefined;
        let via: { value: string; span: Token["span"] } | undefined;
        let endSpan = state.span;
        if (peek().kind === "Ident" && peek().lexeme === "from") {
          advance();
          const srcId = expectIdent("source character or persona after 'from'");
          if (!srcId) return null;
          learnSource = srcId;
          endSpan = srcId.span;
          if (peek().kind === "Ident" && peek().lexeme === "via") {
            advance();
            const chTok = expect("String", "Expected communication channel string literal after 'via'.");
            if (!chTok) return null;
            via = { value: chTok.lexeme, span: chTok.span };
            endSpan = chTok.span;
          }
        } else if (peek().kind === "Ident" && peek().lexeme === "via") {
          const viaTok = advance();
          error(
            viaTok,
            "'via' requires a 'from <Source>' clause before it in 'learn'.",
            'Syntax: `learn <Character> <Fact> as <Epistemic> from <Source> via "<channel>"`.',
          );
          if (check("String")) advance();
          return null;
        }
        const inlineOverride = parseOptionalInlineOverride();
        const stmt: LearnStmt = {
          kind: "LearnStmt",
          character,
          fact,
          state,
          ...(learnSource ? { source: learnSource } : {}),
          ...(via ? { via } : {}),
          ...(inlineOverride ? { inlineOverride } : {}),
          span: mergeSpans(tok.span, inlineOverride ? inlineOverride.span : endSpan),
        };
        return stmt;
      }
      case "KwForget": {
        advance();
        const characters: IdentNode[] = [];
        if (match("LBracket")) {
          while (!isAtEnd() && !check("RBracket")) {
            const cId = expectIdent("character in 'forget'");
            if (cId) characters.push(cId);
            if (!match("Comma")) break;
          }
          if (!expect("RBracket", "Expected ']' to close 'forget' character list.")) return null;
        } else {
          const cId = expectIdent("character in 'forget'");
          if (!cId) return null;
          characters.push(cId);
        }

        let factsSpec: ForgetFactsSpec;
        let endSpan: Token["span"];
        if (peek().kind === "Ident" && peek().lexeme === "all") {
          const allTok = advance();
          const except: IdentNode[] = [];
          endSpan = allTok.span;
          if (peek().kind === "Ident" && peek().lexeme === "except") {
            advance();
            if (match("LBracket")) {
              while (!isAtEnd() && !check("RBracket")) {
                const fId = expectIdent("fact in 'forget ... all except'");
                if (fId) except.push(fId);
                if (!match("Comma")) break;
              }
              const rb = expect("RBracket", "Expected ']' to close 'except' fact list.");
              endSpan = rb ? rb.span : previous().span;
            } else {
              const fId = expectIdent("fact in 'forget ... all except'");
              if (!fId) return null;
              except.push(fId);
              endSpan = fId.span;
            }
          }
          factsSpec = { kind: "all", except, span: mergeSpans(allTok.span, endSpan) };
        } else if (check("LBracket")) {
          const lb = advance();
          const factsList: IdentNode[] = [];
          while (!isAtEnd() && !check("RBracket")) {
            const fId = expectIdent("fact in 'forget'");
            if (fId) factsList.push(fId);
            if (!match("Comma")) break;
          }
          const rb = expect("RBracket", "Expected ']' to close 'forget' fact list.");
          endSpan = rb ? rb.span : previous().span;
          factsSpec = { kind: "list", facts: factsList, span: mergeSpans(lb.span, endSpan) };
        } else {
          const fId = expectIdent("fact in 'forget'");
          if (!fId) return null;
          endSpan = fId.span;
          factsSpec = { kind: "list", facts: [fId], span: fId.span };
        }

        let actor: IdentNode | undefined;
        if (peek().kind === "Ident" && peek().lexeme === "by") {
          advance();
          const parsedActor = expectIdent("actor character or persona after 'by'");
          if (!parsedActor) return null;
          actor = parsedActor;
          endSpan = parsedActor.span;
        }
        const stmt: ForgetStmt = {
          kind: "ForgetStmt",
          characters,
          facts: factsSpec,
          ...(actor ? { actor } : {}),
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwCheckpoint": {
        advance();
        const label = expectIdent("checkpoint label");
        if (!label) return null;
        const stmt: CheckpointStmt = {
          kind: "CheckpointStmt",
          label,
          span: mergeSpans(tok.span, label.span),
        };
        return stmt;
      }
      case "KwRewind": {
        advance();
        const label = expectIdent("checkpoint label in 'rewind'");
        if (!label) return null;
        let keepKnowledge: RewindKeepSpec = { kind: "none" };
        let endSpan = label.span;
        if (
          peek().kind === "Ident" &&
          (peek().lexeme === "keeping" || peek().lexeme === "keep")
        ) {
          const keepTok = advance();
          const knowTok = peek();
          if (knowTok.kind !== "Ident" || knowTok.lexeme !== "knowledge") {
            error(
              knowTok,
              `Expected 'knowledge' after '${keepTok.lexeme}' in 'rewind', got '${knowTok.lexeme || "EOF"}'.`,
              "Syntax: `rewind <Label> [keeping knowledge of all | [Char1, ...]]`.",
            );
            return null;
          }
          advance();
          if (
            !expect(
              "KwOf",
              "Expected 'of' after 'knowledge' in 'rewind'.",
              "Syntax: `rewind <Label> [keeping knowledge of all | [Char1, ...]]`.",
            )
          ) {
            return null;
          }
          if (peek().kind === "Ident" && peek().lexeme === "all") {
            const allTok = advance();
            keepKnowledge = { kind: "all", span: mergeSpans(keepTok.span, allTok.span) };
            endSpan = allTok.span;
          } else if (match("LBracket")) {
            const targets: IdentNode[] = [];
            while (!isAtEnd() && !check("RBracket")) {
              const tId = expectIdent("character or persona in 'keeping knowledge of [...]'");
              if (tId) targets.push(tId);
              if (!match("Comma")) break;
            }
            const rb = expect("RBracket", "Expected ']' to close 'keeping knowledge of [...]' list.");
            endSpan = rb ? rb.span : previous().span;
            keepKnowledge = { kind: "characters", targets, span: mergeSpans(keepTok.span, endSpan) };
          } else {
            const tId = expectIdent("character, persona, or 'all' in 'keeping knowledge of'");
            if (!tId) return null;
            endSpan = tId.span;
            keepKnowledge = { kind: "characters", targets: [tId], span: mergeSpans(keepTok.span, endSpan) };
          }
        }
        const stmt: RewindStmt = {
          kind: "RewindStmt",
          label,
          keepKnowledge,
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwOverride": {
        advance();
        const permanent = match("KwPermanent");
        const law = expectIdent("law name in 'override'");
        if (!law) return null;
        if (
          !expect(
            "KwBecause",
            "Expected 'because' followed by a justification string in 'override'.",
            'Syntax: `override [permanent] <Law> because "<reason>"`.',
          )
        ) {
          return null;
        }
        const reasonTok = expect("String", "Expected justification string after 'because'.");
        if (!reasonTok) return null;
        const stmt: OverrideStmt = {
          kind: "OverrideStmt",
          permanent,
          law,
          reason: reasonTok.lexeme,
          reasonSpan: reasonTok.span,
          span: mergeSpans(tok.span, reasonTok.span),
        };
        return stmt;
      }
      case "KwAssume": {
        advance();
        const character = expectIdent("character in 'assume'");
        if (!character) return null;
        if (!expect("KwAs", "Expected 'as' in 'assume' statement.", "Syntax: `assume <Character> as <Persona>`.")) {
          return null;
        }
        const persona = expectIdent("persona in 'assume'");
        if (!persona) return null;
        const stmt: AssumeStmt = {
          kind: "AssumeStmt",
          character,
          persona,
          span: mergeSpans(tok.span, persona.span),
        };
        return stmt;
      }
      case "KwUnmask": {
        advance();
        const character = expectIdent("character in 'unmask'");
        if (!character) return null;
        const stmt: UnmaskStmt = {
          kind: "UnmaskStmt",
          character,
          span: mergeSpans(tok.span, character.span),
        };
        return stmt;
      }
      case "KwBroadcast": {
        advance();
        const fact = expectIdent("fact in 'broadcast'");
        if (!fact) return null;
        let actor: IdentNode | undefined;
        let endSpan = fact.span;
        if (peek().kind === "Ident" && peek().lexeme === "by") {
          advance();
          const parsedActor = expectIdent("actor character or persona after 'by'");
          if (!parsedActor) return null;
          actor = parsedActor;
          endSpan = parsedActor.span;
        }
        let target: BroadcastTarget = { kind: "none" };
        if (match("KwTo")) {
          if (peek().kind === "Ident" && peek().lexeme === "all") {
            const allTok = advance();
            target = { kind: "all", span: allTok.span };
            endSpan = allTok.span;
          } else {
            const lbracket = expect(
              "LBracket",
              "Expected 'all' or '[Loc1, Loc2]' after 'to' in 'broadcast'.",
              "Syntax: `broadcast <Fact> [by <Actor>] [to all | to [Loc1, Loc2]]`.",
            );
            if (!lbracket) return null;
            const locs: IdentNode[] = [];
            while (!isAtEnd() && !check("RBracket")) {
              const locId = expectIdent("location in 'broadcast to [...]'");
              if (locId) locs.push(locId);
              if (!match("Comma")) break;
            }
            const rbracket = expect("RBracket", "Expected ']' to close 'broadcast to [...]' list.");
            const listEnd = rbracket ? rbracket.span : previous().span;
            target = {
              kind: "locations",
              locations: locs,
              span: mergeSpans(lbracket.span, listEnd),
            };
            endSpan = listEnd;
          }
        }
        const stmt: BroadcastStmt = {
          kind: "BroadcastStmt",
          fact,
          ...(actor ? { actor } : {}),
          target,
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwAllow": {
        advance();
        const category = expectIdent("audit category in 'allow'");
        if (!category) return null;
        if (
          !expect(
            "KwBecause",
            "Expected 'because' followed by a justification string in 'allow'.",
            'Syntax: `allow <category> because "<reason>"`.',
          )
        ) {
          return null;
        }
        const reasonTok = expect("String", "Expected justification string after 'because'.");
        if (!reasonTok) return null;
        const stmt: AllowStmt = {
          kind: "AllowStmt",
          category,
          reason: reasonTok.lexeme,
          reasonSpan: reasonTok.span,
          span: mergeSpans(tok.span, reasonTok.span),
        };
        return stmt;
      }
      case "KwAction": {
        advance();
        let actor: IdentNode | null = null;
        if (!check("String")) {
          const parsedActor = expectIdent("actor character or persona in 'action'");
          if (!parsedActor) return null;
          if (!expect("Colon", `Expected ':' after '${parsedActor.name}' in 'action'.`)) return null;
          actor = parsedActor;
        }
        const textTok = expect("String", "Expected action description string literal.");
        if (!textTok) return null;
        const stmt: ActionStmt = {
          kind: "ActionStmt",
          actor,
          text: textTok.lexeme,
          textSpan: textTok.span,
          span: mergeSpans(tok.span, textTok.span),
        };
        return stmt;
      }
      case "KwObserve": {
        advance();
        const observer = expectIdent("observer character or persona in 'observe'");
        if (!observer) return null;
        const fact = expectIdent("fact in 'observe'");
        if (!fact) return null;
        let state: IdentNode | undefined;
        let target: IdentNode | undefined;
        let via: { value: string; span: Token["span"] } | undefined;
        let endSpan = fact.span;

        if (match("KwAs")) {
          const parsedState = expectIdent("epistemic state in 'observe'");
          if (!parsedState) return null;
          state = parsedState;
          endSpan = parsedState.span;
        }
        if (match("KwOf")) {
          const parsedTarget = expectIdent("target entity or location after 'of' in 'observe'");
          if (!parsedTarget) return null;
          target = parsedTarget;
          endSpan = parsedTarget.span;
        }
        if (peek().kind === "Ident" && peek().lexeme === "via") {
          advance();
          const viaTok = expect("String", "Expected evidence string literal after 'via' in 'observe'.");
          if (!viaTok) return null;
          via = { value: viaTok.lexeme, span: viaTok.span };
          endSpan = viaTok.span;
        }
        const stmt: ObserveStmt = {
          kind: "ObserveStmt",
          observer,
          fact,
          ...(state ? { state, explicitState: true } : { explicitState: false }),
          ...(target ? { target } : {}),
          ...(via ? { via } : {}),
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwAttach": {
        advance();
        const entities: IdentNode[] = [];
        if (match("LBracket")) {
          while (!isAtEnd() && !check("RBracket")) {
            const eId = expectIdent("character or persona in 'attach'");
            if (eId) entities.push(eId);
            if (!match("Comma")) break;
          }
          if (!expect("RBracket", "Expected ']' to close 'attach' entity list.")) return null;
        } else {
          const eId = expectIdent("character or persona in 'attach'");
          if (!eId) return null;
          entities.push(eId);
        }
        if (!expect("KwTo", "Expected 'to' in 'attach' statement.", "Syntax: `attach <Entity> to <Host>`.")) {
          return null;
        }
        const host = expectIdent("host character or persona in 'attach'");
        if (!host) return null;
        const stmt: AttachStmt = {
          kind: "AttachStmt",
          entities,
          host,
          span: mergeSpans(tok.span, host.span),
        };
        return stmt;
      }
      case "KwDetach": {
        advance();
        const entities: IdentNode[] = [];
        let endSpan = tok.span;
        if (match("LBracket")) {
          while (!isAtEnd() && !check("RBracket")) {
            const eId = expectIdent("character or persona in 'detach'");
            if (eId) entities.push(eId);
            if (!match("Comma")) break;
          }
          const rb = expect("RBracket", "Expected ']' to close 'detach' entity list.");
          endSpan = rb ? rb.span : previous().span;
        } else {
          const eId = expectIdent("character or persona in 'detach'");
          if (!eId) return null;
          entities.push(eId);
          endSpan = eId.span;
        }
        const stmt: DetachStmt = {
          kind: "DetachStmt",
          entities,
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwDestroy": {
        advance();
        const item = expectIdent("item in 'destroy'");
        if (!item) return null;
        let actor: IdentNode | undefined;
        let endSpan = item.span;
        if (peek().kind === "Ident" && peek().lexeme === "by") {
          advance();
          const parsedActor = expectIdent("actor character or persona after 'by'");
          if (!parsedActor) return null;
          actor = parsedActor;
          endSpan = parsedActor.span;
        }
        const stmt: DestroyStmt = {
          kind: "DestroyStmt",
          item,
          ...(actor ? { actor } : {}),
          span: mergeSpans(tok.span, endSpan),
        };
        return stmt;
      }
      case "KwDialogue": {
        advance();
        const character = expectIdent("speaker character or persona in 'dialogue'");
        if (!character) return null;
        let through: DialogueThroughNode | undefined;
        if (peek().kind === "Ident" && peek().lexeme === "through") {
          advance();
          if (check("String")) {
            const chTok = advance();
            through = { kind: "channel", value: chTok.lexeme, span: chTok.span };
          } else {
            const target = expectIdent("vessel or medium after 'through' in 'dialogue'");
            if (!target) return null;
            through = { kind: "entity", target, span: target.span };
          }
        }
        if (!expect("Colon", `Expected ':' after '${character.name}' in 'dialogue'.`)) return null;
        const textTok = expect("String", "Expected dialogue string literal.");
        if (!textTok) return null;
        const stmt: DialogueStmt = {
          kind: "DialogueStmt",
          character,
          ...(through ? { through } : {}),
          text: textTok.lexeme,
          textSpan: textTok.span,
          span: mergeSpans(tok.span, textTok.span),
        };
        return stmt;
      }
      case "Ident": {
        if (tok.lexeme === "join") {
          advance();
          const character = expectIdent("character in 'join'");
          if (!character) return null;
          const faction = expectIdent("faction in 'join'");
          if (!faction) return null;
          const stmt: JoinFactionStmt = {
            kind: "JoinFactionStmt",
            character,
            faction,
            span: mergeSpans(tok.span, faction.span),
          };
          return stmt;
        }
        if (tok.lexeme === "leave") {
          advance();
          const character = expectIdent("character in 'leave'");
          if (!character) return null;
          const faction = expectIdent("faction in 'leave'");
          if (!faction) return null;
          const stmt: LeaveFactionStmt = {
            kind: "LeaveFactionStmt",
            character,
            faction,
            span: mergeSpans(tok.span, faction.span),
          };
          return stmt;
        }
        if (tok.lexeme === "consume") {
          advance();
          const amount = parseExpr();
          if (!amount) return null;
          const resource = expectIdent("resource name in 'consume'");
          if (!resource) return null;
          if (peek().kind !== "Ident" || peek().lexeme !== "from") {
            error(peek(), "Expected 'from' in 'consume' statement.", "Syntax: `consume <amount> <Resource> from <Character>`.");
            return null;
          }
          advance();
          const owner = expectIdent("character in 'consume'");
          if (!owner) return null;
          const stmt: ConsumeResourceStmt = {
            kind: "ConsumeResourceStmt",
            amount,
            resource,
            owner,
            span: mergeSpans(tok.span, owner.span),
          };
          return stmt;
        }
        if (tok.lexeme === "grant") {
          advance();
          const amount = parseExpr();
          if (!amount) return null;
          const resource = expectIdent("resource name in 'grant'");
          if (!resource) return null;
          if (!expect("KwTo", "Expected 'to' in 'grant' statement.", "Syntax: `grant <amount> <Resource> to <Character>`.")) {
            return null;
          }
          const owner = expectIdent("character in 'grant'");
          if (!owner) return null;
          const stmt: GrantResourceStmt = {
            kind: "GrantResourceStmt",
            amount,
            resource,
            owner,
            span: mergeSpans(tok.span, owner.span),
          };
          return stmt;
        }
        if (tok.lexeme === "infer") {
          advance();
          const observer = expectIdent("observer character or persona in 'infer'");
          if (!observer) return null;
          const target = expectIdent("target character in 'infer'");
          if (!target) return null;
          if (!expect("Dot", `Expected '.knowledge[<Fact>]' after '${target.name}' in 'infer'.`)) return null;
          const kTok = peek();
          if (kTok.kind !== "Ident" || kTok.lexeme !== "knowledge") {
            error(kTok, `Expected 'knowledge' after '${target.name}.' in 'infer'.`, 'Syntax: `infer <Observer> <Target>.knowledge[<Fact>] as <State> [via "<evidence>"]`.');
            return null;
          }
          advance();
          if (!expect("LBracket", "Expected '[' before fact in 'infer'.")) return null;
          const fact = expectIdent("fact in 'infer'");
          if (!fact) return null;
          if (!expect("RBracket", "Expected ']' after fact in 'infer'.")) return null;
          if (!expect("KwAs", "Expected 'as' in 'infer' statement.", 'Syntax: `infer <Observer> <Target>.knowledge[<Fact>] as <State> [via "<evidence>"]`.')) return null;
          const state = expectIdent("epistemic state in 'infer'");
          if (!state) return null;
          let via: { value: string; span: Token["span"] } | undefined;
          let endSpan = state.span;
          if (peek().kind === "Ident" && peek().lexeme === "via") {
            advance();
            const viaTok = expect("String", "Expected evidence string literal after 'via' in 'infer'.");
            if (!viaTok) return null;
            via = { value: viaTok.lexeme, span: viaTok.span };
            endSpan = viaTok.span;
          }
          const stmt: InferStmt = {
            kind: "InferStmt",
            observer,
            target,
            fact,
            state,
            ...(via ? { via } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "deceive") {
          advance();
          const deceiver = expectIdent("deceiver character or persona in 'deceive'");
          if (!deceiver) return null;
          const target = expectIdent("target character in 'deceive'");
          if (!target) return null;
          if (peek().kind !== "Ident" || peek().lexeme !== "about") {
            error(peek(), "Expected 'about' in 'deceive' statement.", 'Syntax: `deceive <Deceiver> <Target> about <Fact> as <State> [via "<channel>"]`.');
            return null;
          }
          advance();
          const fact = expectIdent("fact in 'deceive'");
          if (!fact) return null;
          if (!expect("KwAs", "Expected 'as' in 'deceive' statement.", 'Syntax: `deceive <Deceiver> <Target> about <Fact> as <State> [via "<channel>"]`.')) return null;
          const state = expectIdent("epistemic state in 'deceive'");
          if (!state) return null;
          let via: { value: string; span: Token["span"] } | undefined;
          let endSpan = state.span;
          if (peek().kind === "Ident" && peek().lexeme === "via") {
            advance();
            const viaTok = expect("String", "Expected channel string literal after 'via' in 'deceive'.");
            if (!viaTok) return null;
            via = { value: viaTok.lexeme, span: viaTok.span };
            endSpan = viaTok.span;
          }
          const inlineOverride = parseOptionalInlineOverride();
          const stmt: DeceiveStmt = {
            kind: "DeceiveStmt",
            deceiver,
            target,
            fact,
            state,
            ...(via ? { via } : {}),
            ...(inlineOverride ? { inlineOverride } : {}),
            span: mergeSpans(tok.span, inlineOverride ? inlineOverride.span : endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "setup") {
          advance();
          const setupId = expectIdent("setup identifier in 'setup'");
          if (!setupId) return null;
          const descTok = expect("String", "Expected description string literal in 'setup'.", 'Syntax: `setup <Id> "<description>" [involving [<Entity>, ...]]`.');
          if (!descTok) return null;
          let involving: IdentNode[] | undefined;
          let endSpan = descTok.span;
          if (peek().kind === "Ident" && peek().lexeme === "involving") {
            advance();
            if (!expect("LBracket", "Expected '[' after 'involving' in 'setup'.")) return null;
            involving = [];
            while (!isAtEnd() && !check("RBracket")) {
              const ent = expectIdent("entity identifier in 'setup ... involving [...]'");
              if (ent) involving.push(ent);
              if (!match("Comma")) break;
            }
            const rBracket = expect("RBracket", "Expected ']' to close 'involving' list in 'setup'.");
            if (!rBracket) return null;
            endSpan = rBracket.span;
          }
          const stmt: SetupStmt = {
            kind: "SetupStmt",
            id: setupId,
            description: { value: descTok.lexeme, span: descTok.span },
            ...(involving ? { involving } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "payoff") {
          advance();
          const setupId = expectIdent("setup identifier in 'payoff'");
          if (!setupId) return null;
          const stmt: PayoffStmt = {
            kind: "PayoffStmt",
            id: setupId,
            span: mergeSpans(tok.span, setupId.span),
          };
          return stmt;
        }
        error(
          tok,
          `Unexpected token '${tok.lexeme || "EOF"}' in scene body.`,
          "Valid statements: 'requires', 'set', 'move', 'transfer', 'consume', 'grant', 'join', 'leave', 'destroy', 'learn', 'infer', 'deceive', 'setup', 'payoff', 'observe', 'attach', 'detach', 'forget', 'checkpoint', 'rewind', 'broadcast', 'allow', 'assume', 'unmask', 'override', 'action', 'dialogue'.",
        );
        advance();
        return null;
      }
      default:
        if (tok.lexeme === "infer") {
          advance();
          const observer = expectIdent("observer character or persona in 'infer'");
          if (!observer) return null;
          const target = expectIdent("target character in 'infer'");
          if (!target) return null;
          if (!expect("Dot", `Expected '.knowledge[<Fact>]' after '${target.name}' in 'infer'.`)) return null;
          const kTok = peek();
          if (kTok.kind !== "Ident" || kTok.lexeme !== "knowledge") {
            error(kTok, `Expected 'knowledge' after '${target.name}.' in 'infer'.`, 'Syntax: `infer <Observer> <Target>.knowledge[<Fact>] as <State> [via "<evidence>"]`.');
            return null;
          }
          advance();
          if (!expect("LBracket", "Expected '[' before fact in 'infer'.")) return null;
          const fact = expectIdent("fact in 'infer'");
          if (!fact) return null;
          if (!expect("RBracket", "Expected ']' after fact in 'infer'.")) return null;
          if (!expect("KwAs", "Expected 'as' in 'infer' statement.", 'Syntax: `infer <Observer> <Target>.knowledge[<Fact>] as <State> [via "<evidence>"]`.')) return null;
          const state = expectIdent("epistemic state in 'infer'");
          if (!state) return null;
          let via: { value: string; span: Token["span"] } | undefined;
          let endSpan = state.span;
          if (peek().kind === "Ident" && peek().lexeme === "via") {
            advance();
            const viaTok = expect("String", "Expected evidence string literal after 'via' in 'infer'.");
            if (!viaTok) return null;
            via = { value: viaTok.lexeme, span: viaTok.span };
            endSpan = viaTok.span;
          }
          const stmt: InferStmt = {
            kind: "InferStmt",
            observer,
            target,
            fact,
            state,
            ...(via ? { via } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "deceive") {
          advance();
          const deceiver = expectIdent("deceiver character or persona in 'deceive'");
          if (!deceiver) return null;
          const target = expectIdent("target character in 'deceive'");
          if (!target) return null;
          if (peek().kind !== "Ident" || peek().lexeme !== "about") {
            error(peek(), "Expected 'about' in 'deceive' statement.", 'Syntax: `deceive <Deceiver> <Target> about <Fact> as <State> [via "<channel>"]`.');
            return null;
          }
          advance();
          const fact = expectIdent("fact in 'deceive'");
          if (!fact) return null;
          if (!expect("KwAs", "Expected 'as' in 'deceive' statement.", 'Syntax: `deceive <Deceiver> <Target> about <Fact> as <State> [via "<channel>"]`.')) return null;
          const state = expectIdent("epistemic state in 'deceive'");
          if (!state) return null;
          let via: { value: string; span: Token["span"] } | undefined;
          let endSpan = state.span;
          if (peek().kind === "Ident" && peek().lexeme === "via") {
            advance();
            const viaTok = expect("String", "Expected channel string literal after 'via' in 'deceive'.");
            if (!viaTok) return null;
            via = { value: viaTok.lexeme, span: viaTok.span };
            endSpan = viaTok.span;
          }
          const inlineOverride = parseOptionalInlineOverride();
          const stmt: DeceiveStmt = {
            kind: "DeceiveStmt",
            deceiver,
            target,
            fact,
            state,
            ...(via ? { via } : {}),
            ...(inlineOverride ? { inlineOverride } : {}),
            span: mergeSpans(tok.span, inlineOverride ? inlineOverride.span : endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "setup") {
          advance();
          const setupId = expectIdent("setup identifier in 'setup'");
          if (!setupId) return null;
          const descTok = expect("String", "Expected description string literal in 'setup'.", 'Syntax: `setup <Id> "<description>" [involving [<Entity>, ...]]`.');
          if (!descTok) return null;
          let involving: IdentNode[] | undefined;
          let endSpan = descTok.span;
          if (peek().kind === "Ident" && peek().lexeme === "involving") {
            advance();
            if (!expect("LBracket", "Expected '[' after 'involving' in 'setup'.")) return null;
            involving = [];
            while (!isAtEnd() && !check("RBracket")) {
              const ent = expectIdent("entity identifier in 'setup ... involving [...]'");
              if (ent) involving.push(ent);
              if (!match("Comma")) break;
            }
            const rBracket = expect("RBracket", "Expected ']' to close 'involving' list in 'setup'.");
            if (!rBracket) return null;
            endSpan = rBracket.span;
          }
          const stmt: SetupStmt = {
            kind: "SetupStmt",
            id: setupId,
            description: { value: descTok.lexeme, span: descTok.span },
            ...(involving ? { involving } : {}),
            span: mergeSpans(tok.span, endSpan),
          };
          return stmt;
        }
        if (tok.lexeme === "payoff") {
          advance();
          const setupId = expectIdent("setup identifier in 'payoff'");
          if (!setupId) return null;
          const stmt: PayoffStmt = {
            kind: "PayoffStmt",
            id: setupId,
            span: mergeSpans(tok.span, setupId.span),
          };
          return stmt;
        }
        error(
          tok,
          `Unexpected token '${tok.lexeme || "EOF"}' in scene body.`,
          "Valid statements: 'requires', 'set', 'move', 'transfer', 'consume', 'grant', 'join', 'leave', 'destroy', 'learn', 'infer', 'deceive', 'setup', 'payoff', 'observe', 'attach', 'detach', 'forget', 'checkpoint', 'rewind', 'broadcast', 'allow', 'assume', 'unmask', 'override', 'action', 'dialogue'.",
        );
        advance();
        return null;
    }
  };

  const parseSceneDecl = (
    timeline: SceneTimeline = "main",
    prefixSpan?: Token["span"],
  ): SceneDecl | null => {
    const kw = advance();
    const nameTok = expect("String", "Expected scene name string literal after 'scene'.");
    if (!nameTok) return null;

    let fromInitial = false;
    let fromInitialSpan: Token["span"] | undefined;
    let atLocation: IdentNode | undefined;
    let recountBy: IdentNode | undefined;
    let presentCharacters: IdentNode[] | undefined;
    let presentSpan: Token["span"] | undefined;
    let atTime: SceneDecl["atTime"];
    let duration: SceneDecl["duration"];
    let after: SceneDecl["after"];
    let concurrentWith: SceneDecl["concurrentWith"];
    let sourceAnchor: SourceAnchorNode | undefined;

    while (!isAtEnd() && !check("LBrace")) {
      const hTok = peek();
      if (hTok.kind === "At") {
        const atTok = advance();
        const tagTok = peek();
        if (tagTok.kind !== "Ident" || tagTok.lexeme !== "source") {
          error(
            tagTok,
            `Expected 'source' after '@' in scene header, got '${tagTok.lexeme || "EOF"}'.`,
            "Syntax: `@source L<start>-L<end>` or `@source L<line>`.",
          );
          if (!isAtEnd() && !check("LBrace")) advance();
          continue;
        }
        advance();
        const parseLineToken = (label: string): { line: number; span: Token["span"] } | null => {
          const lt = peek();
          if (lt.kind !== "Ident") {
            error(
              lt,
              `Expected line anchor (e.g. L12) for ${label} in '@source', got '${lt.lexeme || "EOF"}'.`,
              "Syntax: `@source L<start>-L<end>`.",
            );
            return null;
          }
          const m = /^L(\d+)$/.exec(lt.lexeme);
          if (!m) {
            error(
              lt,
              `Invalid line anchor '${lt.lexeme}' for ${label} in '@source'.`,
              "Line anchors must use uppercase 'L' followed by digits, e.g. `L10-L42`.",
            );
            return null;
          }
          advance();
          return { line: Number.parseInt(m[1]!, 10), span: lt.span };
        };
        const startAnchor = parseLineToken("start line");
        if (!startAnchor) continue;
        let endAnchor = startAnchor;
        if (match("Minus")) {
          const parsedEnd = parseLineToken("end line");
          if (!parsedEnd) continue;
          endAnchor = parsedEnd;
        }
        const anchorSpan = mergeSpans(atTok.span, endAnchor.span);
        if (sourceAnchor) {
          diagnostics.push({
            code: "DuplicateSymbolError",
            severity: "error",
            message: `Duplicate '@source' anchor on scene "${nameTok.lexeme}".`,
            span: anchorSpan,
            related: [{ message: "Previous '@source' anchor is here.", span: sourceAnchor.span }],
          });
        } else {
          sourceAnchor = {
            startLine: startAnchor.line,
            endLine: endAnchor.line,
            span: anchorSpan,
          };
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "by") {
        advance();
        const witnessId = expectIdent("witness character or persona after 'by' in recount scene header");
        if (!witnessId) continue;
        if (timeline !== "recount") {
          error(hTok, "'by <Witness>' is only allowed on 'recount' scenes.");
        } else if (recountBy) {
          error(hTok, "Duplicate 'by <Witness>' clause in recount scene header.");
        } else {
          recountBy = witnessId;
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "from") {
        advance();
        const initTok = peek();
        if (initTok.kind !== "Ident" || initTok.lexeme !== "initial") {
          error(
            initTok,
            `Expected 'initial' after 'from' in scene header, got '${initTok.lexeme || "EOF"}'.`,
            "Syntax: `flashback scene \"Name\" from initial [at <Location>] [with [Char1, ...]] { ... }`.",
          );
          if (!isAtEnd() && !check("LBrace")) advance();
          continue;
        }
        advance();
        const clauseSpan = mergeSpans(hTok.span, initTok.span);
        if (timeline === "main") {
          error(
            clauseSpan ? { ...hTok, span: clauseSpan } : hTok,
            "'from initial' is only allowed on 'flashback', 'flashforward', or 'recount' scenes.",
          );
        } else if (fromInitial) {
          error(hTok, "Duplicate 'from initial' clause in scene header.");
        } else {
          fromInitial = true;
          fromInitialSpan = clauseSpan;
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "at") {
        advance();
        const locId = expectIdent("location after 'at' in scene header");
        if (!locId) continue;
        if (timeline === "main") {
          error(hTok, "'at <Location>' is only allowed on 'flashback', 'flashforward', or 'recount' scenes.");
        } else if (atLocation) {
          error(hTok, "Duplicate 'at <Location>' clause in scene header.");
        } else {
          atLocation = locId;
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "at_time") {
        advance();
        const tTok = expect("String", 'Expected timestamp string after \'at_time\' (e.g. "14:00" or "D2 09:30").');
        if (!tTok) continue;
        const mins = parseTimestampMinutes(tTok.lexeme);
        if (mins === null) {
          diagnostics.push({
            code: "InvalidTimeFormatError",
            severity: "error",
            message: `Invalid timestamp '${tTok.lexeme}' in 'at_time'.`,
            span: tTok.span,
            hint: 'Use 24-hour format "HH:MM" (e.g. "14:30") or multi-day format "D<N> HH:MM" (e.g. "D2 08:15").',
          });
        } else if (atTime) {
          error(hTok, "Duplicate 'at_time' clause in scene header.");
        } else {
          atTime = { raw: tTok.lexeme, minutes: mins, span: mergeSpans(hTok.span, tTok.span) };
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "duration") {
        advance();
        const dTok = expect("Duration", "Expected duration literal after 'duration' (e.g. 20m, 1h, 2d).");
        if (!dTok) continue;
        if (duration) {
          error(hTok, "Duplicate 'duration' clause in scene header.");
        } else {
          duration = {
            raw: dTok.lexeme,
            minutes: parseDurationMinutes(dTok.lexeme),
            span: mergeSpans(hTok.span, dTok.span),
          };
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "after") {
        advance();
        const sTok = expect("String", 'Expected scene name string literal after \'after\'.');
        if (!sTok) continue;
        let offsetMinutes = 0;
        let endSpan = sTok.span;
        if (match("Plus")) {
          const offTok = expect("Duration", "Expected duration literal after '+' in 'after' clause (e.g. 10m).");
          if (offTok) {
            offsetMinutes = parseDurationMinutes(offTok.lexeme);
            endSpan = offTok.span;
          }
        }
        if (after) {
          error(hTok, "Duplicate 'after' clause in scene header.");
        } else {
          after = {
            sceneName: sTok.lexeme,
            sceneNameSpan: sTok.span,
            offsetMinutes,
            span: mergeSpans(hTok.span, endSpan),
          };
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "concurrent") {
        advance();
        const withTok = peek();
        if (withTok.kind !== "Ident" || withTok.lexeme !== "with") {
          error(withTok, "Expected 'with' after 'concurrent' in scene header.", 'Syntax: `concurrent with "SceneName"`.');
          continue;
        }
        advance();
        const sTok = expect("String", 'Expected scene name string literal after \'concurrent with\'.');
        if (!sTok) continue;
        if (concurrentWith) {
          error(hTok, "Duplicate 'concurrent with' clause in scene header.");
        } else {
          concurrentWith = {
            sceneName: sTok.lexeme,
            sceneNameSpan: sTok.span,
            span: mergeSpans(hTok.span, sTok.span),
          };
        }
      } else if (hTok.kind === "Ident" && hTok.lexeme === "with") {
        advance();
        const lbracket = expect("LBracket", "Expected '[' after 'with' in scene header.");
        if (!lbracket) continue;
        const chars: IdentNode[] = [];
        while (!isAtEnd() && !check("RBracket")) {
          const cId = expectIdent("character in 'with [...]' scene header");
          if (cId) chars.push(cId);
          if (!match("Comma")) break;
        }
        const rbracket = expect("RBracket", "Expected ']' to close 'with [...]' scene header.");
        const listSpan = mergeSpans(lbracket.span, rbracket ? rbracket.span : previous().span);
        if (timeline === "main") {
          error(hTok, "'with [...]' is only allowed on 'flashback', 'flashforward', or 'recount' scenes.");
        } else if (presentCharacters !== undefined) {
          error(hTok, "Duplicate 'with [...]' clause in scene header.");
        } else {
          presentCharacters = chars;
          presentSpan = listSpan;
        }
      } else {
        break;
      }
    }

    if (timeline === "recount" && !recountBy) {
      error(
        nameTok,
        `'recount' scene "${nameTok.lexeme}" requires 'by <Witness>'.`,
        'Syntax: `recount scene "Name" by <Witness> { ... }`.',
      );
    }

    if (!expect("LBrace", `Expected '{' after scene "${nameTok.lexeme}".`)) return null;

    const statements: SceneStmt[] = [];
    while (!isAtEnd() && !check("RBrace")) {
      if (isTopLevelStart()) break;
      const beforeIdx = current;
      const stmt = parseSceneStmt();
      if (stmt) {
        statements.push(stmt);
      } else {
        if (current === beforeIdx && !isAtEnd()) advance();
        while (
          !isAtEnd() &&
          !check("RBrace") &&
          !isTopLevelStart() &&
          !isSceneStmtStart(peek())
        ) {
          advance();
        }
      }
    }

    const rbrace = expect("RBrace", `Expected '}' to close scene "${nameTok.lexeme}".`);
    return {
      kind: "SceneDecl",
      name: nameTok.lexeme,
      nameSpan: nameTok.span,
      timeline,
      ...(recountBy ? { recountBy } : {}),
      ...(fromInitial ? { fromInitial, fromInitialSpan } : {}),
      ...(atLocation ? { atLocation } : {}),
      ...(presentCharacters !== undefined ? { presentCharacters, presentSpan } : {}),
      ...(atTime ? { atTime } : {}),
      ...(duration ? { duration } : {}),
      ...(after ? { after } : {}),
      ...(concurrentWith ? { concurrentWith } : {}),
      ...(sourceAnchor ? { sourceAnchor } : {}),
      statements,
      span: mergeSpans(prefixSpan ?? kw.span, rbrace ? rbrace.span : previous().span),
    };
  };

  const parseImportDecl = (): ImportDecl | null => {
    const kw = advance();
    const pathTok = expect("String", "Expected module path string literal after 'import'.");
    if (!pathTok) return null;
    if (pathTok.lexeme.trim().length === 0) {
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: "Import path cannot be empty.",
        span: pathTok.span,
        hint: 'Provide a relative path to a .kn file, e.g. `import "./bible/characters.kn"`.',
      });
      return null;
    }
    return {
      kind: "ImportDecl",
      path: pathTok.lexeme,
      pathSpan: pathTok.span,
      span: mergeSpans(kw.span, pathTok.span),
    };
  };

  const parseContinuesDecl = (): ContinuesDecl | null => {
    const kw = advance();
    const pathTok = expect("String", "Expected previous episode path string literal after 'continues'.");
    if (!pathTok) return null;
    if (pathTok.lexeme.trim().length === 0) {
      diagnostics.push({
        code: "ModuleResolveError",
        severity: "error",
        message: "Continues path cannot be empty.",
        span: pathTok.span,
        hint: 'Provide a relative path to the previous episode, e.g. `continues "./ep01.kn"`.',
      });
      return null;
    }
    return {
      kind: "ContinuesDecl",
      path: pathTok.lexeme,
      pathSpan: pathTok.span,
      span: mergeSpans(kw.span, pathTok.span),
    };
  };

  // --- Main loop ---
  const declarations: Declaration[] = [];
  while (!isAtEnd()) {
    const tok = peek();
    let decl: Declaration | null = null;
    switch (tok.kind) {
      case "KwImport":
        decl = parseImportDecl();
        break;
      case "KwContinues":
        decl = parseContinuesDecl();
        break;
      case "KwLocation":
        decl = parseLocationDecl();
        break;
      case "KwFact":
        decl = parseFactDecl(false);
        break;
      case "Ident": {
        if (tok.lexeme === "event" && peek(1).kind === "KwFact") {
          const eventTok = advance();
          decl = parseFactDecl(true, eventTok.span);
          break;
        }
        if (tok.lexeme === "ephemeral" && peek(1).kind === "KwLocation") {
          const ephTok = advance();
          decl = parseLocationDecl(true, ephTok.span);
          break;
        }
        if (tok.lexeme === "recount" && peek(1).kind === "KwScene") {
          const recTok = advance();
          decl = parseSceneDecl("recount", recTok.span);
          break;
        }
        if (tok.lexeme === "relation") {
          decl = parseRelationDecl();
          break;
        }
        if (tok.lexeme === "faction") {
          decl = parseFactionDecl();
          break;
        }
        if (tok.lexeme === "resource") {
          decl = parseResourceDecl();
          break;
        }
        if (tok.lexeme === "extend" || tok.lexeme === "declare") {
          const isExtension = tok.lexeme === "extend";
          const isDeclare = tok.lexeme === "declare";
          const modTok = advance();
          const next = peek();
          if (next.kind === "KwLocation") {
            const d = parseLocationDecl(false, modTok.span);
            if (d) {
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          if (next.kind === "Ident" && next.lexeme === "ephemeral" && peek(1).kind === "KwLocation") {
            advance();
            const d = parseLocationDecl(true, modTok.span);
            if (d) {
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          if (next.kind === "KwFact") {
            const d = parseFactDecl(false, modTok.span, { allowEmptyBody: isDeclare });
            if (d) {
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          if (next.kind === "Ident" && next.lexeme === "event" && peek(1).kind === "KwFact") {
            advance();
            const d = parseFactDecl(true, modTok.span, { allowEmptyBody: isDeclare });
            if (d) {
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          if (next.kind === "KwCharacter") {
            const d = parseCharacterDecl({ allowEmptyBody: isDeclare, prefixSpan: modTok.span });
            if (d) {
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          if (next.kind === "KwItem") {
            const d = parseItemDecl();
            if (d) {
              d.span = mergeSpans(modTok.span, d.span);
              if (isExtension) d.isExtension = true;
              if (isDeclare) d.isDeclare = true;
            }
            decl = d;
            break;
          }
          error(
            next,
            `Expected 'location', 'fact', 'character', or 'item' after '${modTok.lexeme}'.`,
          );
          synchronizeTopLevel();
          continue;
        }
        error(
          tok,
          `Unexpected top-level token '${tok.lexeme || "EOF"}'.`,
          "Valid declarations: 'import', 'continues', 'declare', 'extend', 'location', 'ephemeral location', 'relation', 'faction', 'resource', 'fact', 'event fact', 'persona', 'trait', 'pred', 'character', 'item', 'world', 'law', 'axiom', 'scene', 'flashback scene', 'flashforward scene', 'recount scene'.",
        );
        advance();
        synchronizeTopLevel();
        continue;
      }
      case "KwPersona":
        decl = parsePersonaDecl();
        break;
      case "KwTrait":
        decl = parseTraitDecl();
        break;
      case "KwPred":
        decl = parsePredDecl();
        break;
      case "KwCharacter":
        decl = parseCharacterDecl();
        break;
      case "KwItem":
        decl = parseItemDecl();
        break;
      case "KwWorld":
        decl = parseWorldDecl();
        break;
      case "KwLaw":
        decl = parseLawDecl(false);
        break;
      case "KwAxiom":
        decl = parseLawDecl(true);
        break;
      case "KwScene":
        decl = parseSceneDecl("main");
        break;
      case "KwFlashback": {
        const prefixTok = advance();
        if (!check("KwScene")) {
          error(peek(), "Expected 'scene' after 'flashback'.", 'Syntax: `flashback scene "Name" { ... }`.');
          synchronizeTopLevel();
          continue;
        }
        decl = parseSceneDecl("flashback", prefixTok.span);
        break;
      }
      case "KwFlashforward": {
        const prefixTok = advance();
        if (!check("KwScene")) {
          error(peek(), "Expected 'scene' after 'flashforward'.", 'Syntax: `flashforward scene "Name" { ... }`.');
          synchronizeTopLevel();
          continue;
        }
        decl = parseSceneDecl("flashforward", prefixTok.span);
        break;
      }
      default:
        error(
          tok,
          `Unexpected top-level token '${tok.lexeme || "EOF"}'.`,
          "Valid declarations: 'import', 'continues', 'location', 'fact', 'event fact', 'persona', 'trait', 'pred', 'character', 'item', 'world', 'law', 'axiom', 'scene', 'flashback scene', 'flashforward scene'.",
        );
        advance();
        synchronizeTopLevel();
        continue;
    }
    if (decl) {
      declarations.push(decl);
    } else {
      synchronizeTopLevel();
    }
  }

  return {
    program: { file, declarations },
    diagnostics,
  };
}
