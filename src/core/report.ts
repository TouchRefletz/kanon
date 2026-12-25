import type { AuditCategory, AuditVerdict } from "./auditCage.js";
import type { CompileResult } from "./compiler.js";
import type { KanonLockfile } from "./lockfile.js";
import { getOwn, setOwn } from "./safeRecord.js";

export interface EpisodeReportInput {
  file: string;
  season: string;
  compileResult: CompileResult;
  lockfile: KanonLockfile | null;
}

export interface EpisodeAuditCounts {
  total: number;
  pass: number;
  warn: number;
  fail: number;
  dismissed: number;
  unaudited: number;
}

export interface EpisodeForensicSummary {
  file: string;
  season: string;
  ok: boolean;
  hardErrors: number;
  warnings: number;
  scenesExecuted: number;
  overridesTotal: number;
  overridesGrounded: number;
  overridesUngrounded: number;
  overridesDismissed: number;
  overridesPending: number;
  audit: EpisodeAuditCounts;
  byCategory: Record<string, number>;
}

export interface SeasonForensicSummary {
  season: string;
  episodes: number;
  episodesOk: number;
  hardErrors: number;
  warnings: number;
  scenesExecuted: number;
  overridesTotal: number;
  overridesGrounded: number;
  overridesUngrounded: number;
  overridesDismissed: number;
  overridesPending: number;
  audit: EpisodeAuditCounts;
  byCategory: Record<string, number>;
}

export interface RankedFailureEntry {
  file: string;
  season: string;
  scene: string;
  line: number;
  kind: "override" | "dialogue" | "scene";
  id: string;
  verdict: AuditVerdict;
  category: AuditCategory;
  severity: number | null;
  pFail: number | null;
  isGroundedInCanon: number | null;
  subject: string;
  citedFacts: string[];
  explanation: string;
}

export interface CategoryRankingRow {
  category: string;
  count: number;
}

export interface ForensicReport {
  schemaVersion: "kanon.report.v1";
  totals: {
    episodes: number;
    episodesOk: number;
    hardErrors: number;
    warnings: number;
    scenesExecuted: number;
    overridesTotal: number;
    overridesGrounded: number;
    overridesUngrounded: number;
    overridesDismissed: number;
    overridesPending: number;
    audit: EpisodeAuditCounts;
    totalTokens: number;
  };
  categoryRanking: CategoryRankingRow[];
  seasons: SeasonForensicSummary[];
  episodes: EpisodeForensicSummary[];
  worstInconsistencies: RankedFailureEntry[];
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function emptyAuditCounts(): EpisodeAuditCounts {
  return { total: 0, pass: 0, warn: 0, fail: 0, dismissed: 0, unaudited: 0 };
}

function parseLegacySeverity(explanation: string): number | null {
  const m = /severity=([0-9]+(?:\.[0-9]+)?)\/2\.00/.exec(explanation);
  if (m) return Number(m[1]);
  return null;
}

function parseLegacyPFail(defenseArg: string): number | null {
  const m = /FAIL=([0-9]+(?:\.[0-9]+)?)%/.exec(defenseArg);
  if (m) return Number(m[1]) / 100;
  return null;
}

function parseLegacyGrounded(explanation: string, defenseArg: string): number | null {
  const m = /is_grounded_in_canon=([0-9]+(?:\.[0-9]+)?)%/.exec(explanation)
    ?? /is_grounded_in_canon=([0-9]+(?:\.[0-9]+)?)%/.exec(defenseArg);
  if (m) return Number(m[1]) / 100;
  return null;
}

function truncate(s: string, max = 90): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

export function buildForensicReport(
  inputs: readonly EpisodeReportInput[],
  options?: { topN?: number },
): ForensicReport {
  const rawTopN = options?.topN;
  const topN =
    rawTopN !== undefined && Number.isFinite(rawTopN) ? Math.max(1, Math.floor(rawTopN)) : 20;
  const episodes: EpisodeForensicSummary[] = [];
  const seasonMap = new Map<string, SeasonForensicSummary>();
  const globalByCategory: Record<string, number> = {};
  const allFindings: RankedFailureEntry[] = [];

  const totals = {
    episodes: 0,
    episodesOk: 0,
    hardErrors: 0,
    warnings: 0,
    scenesExecuted: 0,
    overridesTotal: 0,
    overridesGrounded: 0,
    overridesUngrounded: 0,
    overridesDismissed: 0,
    overridesPending: 0,
    audit: emptyAuditCounts(),
    totalTokens: 0,
  };

  for (const input of inputs) {
    const res = input.compileResult;
    const lock = input.lockfile;
    const items = res.auditPayload?.items ?? [];

    const epAudit = emptyAuditCounts();
    const epByCat: Record<string, number> = {};
    let overridesTotal = 0;
    let overridesGrounded = 0;
    let overridesUngrounded = 0;
    let overridesDismissed = 0;
    let overridesPending = 0;

    // Match strictly by the episode's own AuditItem IDs so shared legacy kanon.lock files NEVER double-count!
    for (const item of items) {
      epAudit.total += 1;
      if (item.kind === "override") overridesTotal += 1;

      const dismissed = lock ? getOwn(lock.dismissed, item.id) : undefined;
      if (dismissed) {
        epAudit.dismissed += 1;
        if (item.kind === "override") overridesDismissed += 1;
        continue;
      }

      const cached = lock ? getOwn(lock.entries, item.id) : undefined;
      if (!cached) {
        epAudit.unaudited += 1;
        if (item.kind === "override") overridesPending += 1;
        continue;
      }

      if (cached.metrics?.totalTokens) {
        totals.totalTokens += cached.metrics.totalTokens;
      }

      const r = cached.receipt;
      const severity = cached.metrics?.severity ?? parseLegacySeverity(r.explanation);
      const pFail = cached.metrics?.pFail ?? parseLegacyPFail(r.defense_argument);
      const isGrounded =
        cached.metrics?.isGroundedInCanon ?? parseLegacyGrounded(r.explanation, r.defense_argument);

      if (r.verdict === "PASS") {
        epAudit.pass += 1;
        if (item.kind === "override") {
          if (isGrounded !== null && isGrounded <= 0.45) overridesUngrounded += 1;
          else overridesGrounded += 1;
        }
      } else {
        if (r.verdict === "WARN") epAudit.warn += 1;
        else epAudit.fail += 1;

        if (item.kind === "override") {
          if (
            r.verdict === "FAIL" ||
            r.category === "ungrounded_excuse" ||
            r.category === "weak_override" ||
            (isGrounded !== null && isGrounded <= 0.45)
          ) {
            overridesUngrounded += 1;
          } else {
            overridesGrounded += 1;
          }
        }

        if (r.category !== "none") {
          setOwn(epByCat, r.category, (getOwn(epByCat, r.category) ?? 0) + 1);
          setOwn(globalByCategory, r.category, (getOwn(globalByCategory, r.category) ?? 0) + 1);
        }

        const subject =
          item.kind === "override"
            ? `${item.lawId}: "${truncate(item.reason, 60)}"`
            : item.kind === "dialogue"
              ? `${item.spokenAs ?? item.speaker.id}: "${truncate(item.text, 60)}"`
              : `Scene "${item.scene}"`;

        allFindings.push({
          file: input.file,
          season: input.season,
          scene: item.scene,
          line: item.span.start.line,
          kind: item.kind,
          id: item.id,
          verdict: r.verdict,
          category: r.category,
          severity,
          pFail,
          isGroundedInCanon: isGrounded,
          subject,
          citedFacts: [...r.cited_facts],
          explanation: r.explanation,
        });
      }
    }

    const epSummary: EpisodeForensicSummary = {
      file: input.file,
      season: input.season,
      ok: res.ok,
      hardErrors: res.summary.errors,
      warnings: res.summary.warnings,
      scenesExecuted: res.summary.scenesExecuted,
      overridesTotal,
      overridesGrounded,
      overridesUngrounded,
      overridesDismissed,
      overridesPending,
      audit: epAudit,
      byCategory: epByCat,
    };
    episodes.push(epSummary);

    totals.episodes += 1;
    if (res.ok) totals.episodesOk += 1;
    totals.hardErrors += res.summary.errors;
    totals.warnings += res.summary.warnings;
    totals.scenesExecuted += res.summary.scenesExecuted;
    totals.overridesTotal += overridesTotal;
    totals.overridesGrounded += overridesGrounded;
    totals.overridesUngrounded += overridesUngrounded;
    totals.overridesDismissed += overridesDismissed;
    totals.overridesPending += overridesPending;
    totals.audit.total += epAudit.total;
    totals.audit.pass += epAudit.pass;
    totals.audit.warn += epAudit.warn;
    totals.audit.fail += epAudit.fail;
    totals.audit.dismissed += epAudit.dismissed;
    totals.audit.unaudited += epAudit.unaudited;

    let season = seasonMap.get(input.season);
    if (!season) {
      season = {
        season: input.season,
        episodes: 0,
        episodesOk: 0,
        hardErrors: 0,
        warnings: 0,
        scenesExecuted: 0,
        overridesTotal: 0,
        overridesGrounded: 0,
        overridesUngrounded: 0,
        overridesDismissed: 0,
        overridesPending: 0,
        audit: emptyAuditCounts(),
        byCategory: {},
      };
      seasonMap.set(input.season, season);
    }
    season.episodes += 1;
    if (res.ok) season.episodesOk += 1;
    season.hardErrors += res.summary.errors;
    season.warnings += res.summary.warnings;
    season.scenesExecuted += res.summary.scenesExecuted;
    season.overridesTotal += overridesTotal;
    season.overridesGrounded += overridesGrounded;
    season.overridesUngrounded += overridesUngrounded;
    season.overridesDismissed += overridesDismissed;
    season.overridesPending += overridesPending;
    season.audit.total += epAudit.total;
    season.audit.pass += epAudit.pass;
    season.audit.warn += epAudit.warn;
    season.audit.fail += epAudit.fail;
    season.audit.dismissed += epAudit.dismissed;
    season.audit.unaudited += epAudit.unaudited;
    for (const [cat, cnt] of Object.entries(epByCat)) {
      setOwn(season.byCategory, cat, (getOwn(season.byCategory, cat) ?? 0) + cnt);
    }
  }

  const categoryRanking: CategoryRankingRow[] = Object.entries(globalByCategory)
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count || compareLex(a.category, b.category));

  allFindings.sort((a, b) => {
    const vRank = (v: AuditVerdict): number => (v === "FAIL" ? 2 : v === "WARN" ? 1 : 0);
    if (vRank(b.verdict) !== vRank(a.verdict)) return vRank(b.verdict) - vRank(a.verdict);
    const aSev = a.severity ?? -1;
    const bSev = b.severity ?? -1;
    if (bSev !== aSev) return bSev - aSev;
    const aPF = a.pFail ?? -1;
    const bPF = b.pFail ?? -1;
    if (bPF !== aPF) return bPF - aPF;
    return compareLex(a.file, b.file) || a.line - b.line;
  });

  const seasons = [...seasonMap.values()].sort((a, b) => compareLex(a.season, b.season));

  return {
    schemaVersion: "kanon.report.v1",
    totals,
    categoryRanking,
    seasons,
    episodes,
    worstInconsistencies: allFindings.slice(0, topN),
  };
}

function escapeMdCell(s: string): string {
  return s
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`");
}

function escapeMdInline(s: string): string {
  return s
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "\\`");
}

export function formatForensicReportMarkdown(report: ForensicReport): string {
  const lines: string[] = [];
  const t = report.totals;
  lines.push(`# Kanon Forensic Continuity Report`);
  lines.push(``);
  lines.push(`- **Episodes:** ${t.episodes} (${t.episodesOk} hard-check OK, ${t.episodes - t.episodesOk} with hard errors)`);
  lines.push(`- **Scenes executed:** ${t.scenesExecuted}`);
  lines.push(`- **Hard errors / warnings:** ${t.hardErrors} / ${t.warnings}`);
  lines.push(`- **Overrides:** ${t.overridesTotal} total (${t.overridesGrounded} grounded, ${t.overridesUngrounded} ungrounded, ${t.overridesDismissed} dismissed, ${t.overridesPending} pending)`);
  lines.push(`- **Semantic audit items:** ${t.audit.total} (PASS=${t.audit.pass}, WARN=${t.audit.warn}, FAIL=${t.audit.fail}, DISMISSED=${t.audit.dismissed}, UNAUDITED=${t.audit.unaudited})`);
  if (t.totalTokens > 0) {
    lines.push(`- **Total recorded tokens:** ${t.totalTokens.toLocaleString("en-US")}`);
  }
  lines.push(``);

  if (report.seasons.length > 0) {
    lines.push(`## By Season / Folder`);
    lines.push(`| Season | Episodes | Hard Errors | Overrides (G/U/D/P) | PASS | WARN | FAIL | UNAUDITED |`);
    lines.push(`| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |`);
    for (const s of report.seasons) {
      lines.push(
        `| ${escapeMdCell(s.season)} | ${s.episodes} | ${s.hardErrors} | ${s.overridesGrounded}/${s.overridesUngrounded}/${s.overridesDismissed}/${s.overridesPending} | ${s.audit.pass} | ${s.audit.warn} | ${s.audit.fail} | ${s.audit.unaudited} |`,
      );
    }
    lines.push(``);
  }

  lines.push(`## Failure Category Ranking`);
  if (report.categoryRanking.length === 0) {
    lines.push(`_No WARN/FAIL audit findings recorded._`);
  } else {
    lines.push(`| Rank | Category | Count |`);
    lines.push(`| ---: | --- | ---: |`);
    report.categoryRanking.forEach((row, idx) => {
      lines.push(`| ${idx + 1} | \`${row.category}\` | ${row.count} |`);
    });
  }
  lines.push(``);

  lines.push(`## Worst Inconsistencies (Top ${report.worstInconsistencies.length})`);
  if (report.worstInconsistencies.length === 0) {
    lines.push(`_None recorded._`);
  } else {
    report.worstInconsistencies.forEach((f, idx) => {
      const metricParts: string[] = [];
      if (f.severity !== null) metricParts.push(`sev=${f.severity.toFixed(2)}/2.00`);
      if (f.pFail !== null) metricParts.push(`pFail=${(f.pFail * 100).toFixed(0)}%`);
      if (f.isGroundedInCanon !== null) {
        metricParts.push(`grounded=${(f.isGroundedInCanon * 100).toFixed(0)}%`);
      }
      const metricsStr = metricParts.length > 0 ? ` (${metricParts.join(", ")})` : "";
      const facts =
        f.citedFacts.length > 0
          ? ` | facts: ${f.citedFacts.map((x) => `\`${escapeMdInline(x)}\``).join(", ")}`
          : "";
      lines.push(
        `${idx + 1}. **${f.verdict}** \`${f.category}\`${metricsStr} — \`${escapeMdInline(f.file)}:${f.line}\` [${escapeMdInline(f.scene)}] ${escapeMdInline(f.subject)}${facts}`,
      );
      if (f.explanation.trim().length > 0) {
        lines.push(`   - ${escapeMdInline(truncate(f.explanation, 220))}`);
      }
    });
  }
  lines.push(``);

  lines.push(`## Episode Breakdown`);
  lines.push(`| Episode | Season | OK | Err | Warn | Overrides (G/U/D/P) | PASS | WARN | FAIL | UNAUDITED |`);
  lines.push(`| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |`);
  for (const ep of report.episodes) {
    lines.push(
      `| \`${escapeMdCell(ep.file)}\` | ${escapeMdCell(ep.season)} | ${ep.ok ? "OK" : "FAIL"} | ${ep.hardErrors} | ${ep.warnings} | ${ep.overridesGrounded}/${ep.overridesUngrounded}/${ep.overridesDismissed}/${ep.overridesPending} | ${ep.audit.pass} | ${ep.audit.warn} | ${ep.audit.fail} | ${ep.audit.unaudited} |`,
    );
  }
  lines.push(``);

  return lines.join("\n").trimEnd() + "\n";
}
