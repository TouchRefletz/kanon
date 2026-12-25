export interface Position {
  /** 1-based line number */
  line: number;
  /** 1-based column number */
  column: number;
  /** 0-based UTF-16 offset into source string */
  offset: number;
}

export interface Span {
  file: string;
  start: Position;
  end: Position;
}

export function createSpan(file: string, start: Position, end: Position): Span {
  return { file, start, end };
}

export function mergeSpans(a: Span, b: Span): Span {
  return {
    file: a.file,
    start: a.start.offset <= b.start.offset ? a.start : b.start,
    end: a.end.offset >= b.end.offset ? a.end : b.end,
  };
}
