/**
 * Comment-preserving, string-safe, idempotent canonical formatter for `.kn` / `.knh` files.
 * - Normalizes line endings to LF with a single trailing newline.
 * - Normalizes indentation to 2 spaces driven by `{` / `}` brace depth outside strings/comments.
 * - Strips trailing whitespace per line.
 * - Collapses 2+ consecutive blank lines into a single blank line.
 */
export function formatKanonSource(source: string): string {
  const hasBom = source.charCodeAt(0) === 0xfeff;
  const normalized = (hasBom ? source.slice(1) : source).replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");

  const out: string[] = [];
  let depth = 0;
  let inBlockComment = false;
  let blankRun = 0;

  for (const rawLine of rawLines) {
    const trimmedRight = rawLine.replace(/[ \t]+$/g, "");
    const trimmed = trimmedRight.trim();

    if (trimmed.length === 0) {
      if (out.length === 0) continue;
      blankRun += 1;
      if (blankRun <= 1) out.push("");
      continue;
    }

    blankRun = 0;

    // Count leading closing braces on this line (only when not inside a block comment)
    let leadingCloses = 0;
    if (!inBlockComment) {
      for (let i = 0; i < trimmed.length; i++) {
        if (trimmed[i] === "}") leadingCloses += 1;
        else break;
      }
    }

    const lineDepth = Math.max(0, depth - leadingCloses);
    if (inBlockComment) {
      // Preserve block comment continuation lines without altering interior alignment
      out.push(trimmedRight);
    } else {
      out.push(`${"  ".repeat(lineDepth)}${trimmed}`);
    }

    // Scan braces outside strings and comments
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      const next = trimmed[i + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
      }
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }

  return out.length === 0 ? "" : `${out.join("\n")}\n`;
}
