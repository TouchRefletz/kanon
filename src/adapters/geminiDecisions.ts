import {
  AUDIT_CATEGORIES,
  type AuditCategory,
  type AuditReceipt,
  type AuditVerdict,
} from "../core/auditCage.js";
import {
  type AuditItem,
  extractAllowedFacts,
  extractVisibleEntities,
} from "../core/auditPayload.js";
import type { AuditItemMetrics } from "../core/lockfile.js";
import type { AuditProvider, AuditProviderCallResult } from "../core/auditRunner.js";
import { getOwn, hasOwn } from "../core/safeRecord.js";
import {
  abortableSleep,
  estimateRequestTokens,
  parseApiKeys,
  parseRetryDelayMs,
  type ProviderLogEvent,
  RateLimitedKeyPool,
  redactSecrets,
} from "./keyPool.js";

export const DEFAULT_DECISIONS_MODEL = "gemini-decision-2";
export const DEFAULT_DECISIONS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_CITATION_THRESHOLD = 0.5;
export const DEFAULT_FAIL_THRESHOLD = 0.55;

export interface DecisionsNoulQuestion {
  type: "noul";
  instructions: string;
}

export interface DecisionsChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface DecisionsScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export type DecisionsQuestion =
  | DecisionsNoulQuestion
  | DecisionsChoiceQuestion
  | DecisionsScoreQuestion;

export interface DecisionsRequest {
  model: string;
  input: string;
  questions: Record<string, DecisionsQuestion>;
}

export interface DecisionsNoulAnswer {
  type: "noul";
  noul: number;
  confidence: number;
}

export interface DecisionsChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface DecisionsScoreAnswer {
  type: "score";
  score: number;
  probabilities: Record<string, number>;
  legend?: Record<string, string>;
  confidence: number;
}

export type DecisionsAnswer =
  | DecisionsNoulAnswer
  | DecisionsChoiceAnswer
  | DecisionsScoreAnswer;

export interface DecisionsApiResponse {
  answers?: Record<string, DecisionsAnswer>;
  usage?: {
    total_tokens?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
  };
  error?: {
    message?: string;
    code?: string;
  };
}

export interface GeminiDecisionsProviderOptions {
  apiKey?: string;
  apiKeys?: string[];
  keyPool?: RateLimitedKeyPool;
  rpmLimit?: number;
  tpmLimit?: number;
  model?: string;
  baseUrl?: string;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  timeoutMs?: number;
  citationThreshold?: number;
  /** Minimum probability required to emit FAIL instead of downgrading to WARN (default: 0.55). */
  failThreshold?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  onEvent?: (event: ProviderLogEvent) => void;
}

const KNOWN_MASK_RE = /^.+ \(known to speaker as .+\)$/;
const VALID_DECISION_ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,56}$/;
const FACT_PREFIX = "fact__";
const ENTITY_PREFIX = "entity__";
const MAX_ENTITY_QUESTIONS = 40;
const MAX_FACT_QUESTIONS = 40;

function stripGenerateTail(prompt: string): string {
  return prompt
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("Allowed cited_facts IDs") &&
        !line.startsWith("Allowed cited_entities IDs") &&
        !line.startsWith("Return JSON verdict:"),
    )
    .join("\n")
    .trim();
}

function collectEntityQuestionIds(item: AuditItem): string[] {
  const visible = extractVisibleEntities(item);
  if (item.kind === "override") {
    const touched = new Set<string>([item.lawId]);
    for (const ch of item.stateDiff) {
      const mWorld = /^world\./.exec(ch.path);
      if (mWorld && visible.has("world")) touched.add("world");
      const mEntity = /^(?:characters|items)\.([^.[]+)/.exec(ch.path);
      if (mEntity && visible.has(mEntity[1]!)) touched.add(mEntity[1]!);
    }
    for (const rv of item.ruleStateValues) {
      const root = rv.path.replace(/^prev\./, "").split(/[.[?]/)[0];
      if (root && visible.has(root)) touched.add(root);
      if (typeof rv.value === "string" && visible.has(rv.value)) touched.add(rv.value);
    }
    return [...touched].slice(0, MAX_ENTITY_QUESTIONS);
  }

  if (item.kind === "scene") {
    const out = new Set<string>();
    for (const p of item.participants) {
      if (visible.has(p.id)) out.add(p.id);
      if (p.location !== null && visible.has(p.location)) out.add(p.location);
      if (p.activePersona && visible.has(p.activePersona)) out.add(p.activePersona);
      for (const it of p.items) {
        if (visible.has(it)) out.add(it);
      }
    }
    for (const a of item.arrivals) {
      if (visible.has(a.character)) out.add(a.character);
      if (a.fromLocation !== null && visible.has(a.fromLocation)) out.add(a.fromLocation);
      if (a.toLocation !== null && visible.has(a.toLocation)) out.add(a.toLocation);
    }
    for (const ch of item.stateDiff) {
      if (ch.path.startsWith("world.") && visible.has("world")) out.add("world");
      const m = /^(?:characters|items)\.([^.[]+)/.exec(ch.path);
      if (m && visible.has(m[1]!)) out.add(m[1]!);
    }
    return [...out].slice(0, MAX_ENTITY_QUESTIONS);
  }

  // Dialogue: include clean atomic visible IDs matching Decisions API question-ID rules only
  // (never composite "X (known as Y)", "in RV", or "Emilio (at Loc)" strings).
  const out: string[] = [];
  for (const id of visible) {
    if (KNOWN_MASK_RE.test(id)) continue;
    if (!VALID_DECISION_ENTITY_ID_RE.test(id)) continue;
    if (id === item.speaker.name && id !== item.speaker.id) continue;
    out.push(id);
    if (out.length >= MAX_ENTITY_QUESTIONS) break;
  }
  return out;
}

export interface DecisionsQuestionBuildResult {
  request: DecisionsRequest;
  factKeyMap: Map<string, string>;
  entityKeyMap: Map<string, string>;
}

function makeSafeQuestionKey(
  prefix: string,
  id: string,
  keyMap: Map<string, string>,
  aliasCounter: { n: number },
): string {
  const key = VALID_DECISION_ENTITY_ID_RE.test(id)
    ? `${prefix}${id}`
    : `${prefix}a${aliasCounter.n++}`;
  keyMap.set(key, id);
  return key;
}

export interface DecisionsRequestOptions {
  includeCitations?: boolean;
}

function appendCitationQuestions(
  item: AuditItem,
  questions: Record<string, DecisionsQuestion>,
  factKeyMap: Map<string, string>,
  entityKeyMap: Map<string, string>,
): void {
  const factAlias = { n: 0 };
  const entityAlias = { n: 0 };
  for (const f of item.relevantFacts.slice(0, MAX_FACT_QUESTIONS)) {
    const qKey = makeSafeQuestionKey(FACT_PREFIX, f.id, factKeyMap, factAlias);
    questions[qKey] = {
      type: "noul",
      instructions:
        item.kind === "override"
          ? `Does this canon override directly involve or contradict canon fact '${f.id}'?`
          : item.kind === "scene"
            ? `Does this scene's continuity issue directly involve canon fact '${f.id}'?`
            : `Does the target Dialogue line directly reference, leak, or contradict canon fact '${f.id}'?`,
    };
  }
  for (const ent of collectEntityQuestionIds(item)) {
    if (!VALID_DECISION_ENTITY_ID_RE.test(ent)) continue;
    const qKey = makeSafeQuestionKey(ENTITY_PREFIX, ent, entityKeyMap, entityAlias);
    questions[qKey] = {
      type: "noul",
      instructions:
        item.kind === "override"
          ? `Is '${ent}' directly implicated in this canon override?`
          : item.kind === "scene"
            ? `Is '${ent}' directly implicated in a causality or continuity issue in this scene?`
            : `Is '${ent}' directly implicated in a continuity tension or epistemic issue in the target Dialogue line?`,
    };
  }
}

/**
 * Builds a conditional pass-2 request containing ONLY `fact__*` and `entity__*` citation questions.
 */
export function buildCitationRequestWithMaps(
  item: AuditItem,
  model = DEFAULT_DECISIONS_MODEL,
): DecisionsQuestionBuildResult {
  const input = stripGenerateTail(item.suggestedPrompt);
  const questions: Record<string, DecisionsQuestion> = {};
  const factKeyMap = new Map<string, string>();
  const entityKeyMap = new Map<string, string>();
  appendCitationQuestions(item, questions, factKeyMap, entityKeyMap);
  return { request: { model, input, questions }, factKeyMap, entityKeyMap };
}

/**
 * Builds a Gemini Decisions API request (noul / choice / score) plus reverse key maps
 * for safe aliasing of Unicode or >56-char fact/entity identifiers.
 */
export function buildDecisionsRequestWithMaps(
  item: AuditItem,
  model = DEFAULT_DECISIONS_MODEL,
  options?: DecisionsRequestOptions,
): DecisionsQuestionBuildResult {
  const includeCitations = options?.includeCitations ?? true;
  const input = stripGenerateTail(item.suggestedPrompt);
  const questions: Record<string, DecisionsQuestion> = {};
  const factKeyMap = new Map<string, string>();
  const entityKeyMap = new Map<string, string>();

  if (item.kind === "override") {
    questions["verdict"] = {
      type: "choice",
      instructions:
        "Judge whether the author's canon override justification is acceptable AND genuinely grounded in the provided canon (declared bios, goals, traits, facts, or observable events). Do NOT pass invented motives or hand-wavy excuses.",
      criteria: {
        PASS: "Author justification is coherent and directly grounded in declared bios, goals, traits, facts, direct visual observation at the same location, self-authored action, or established magical link.",
        WARN: "Justification is borderline, slightly hand-wavy, or relies on minor unestablished assumptions worth review.",
        FAIL: "Justification is weak, ungrounded/invented (no support in declared bios/goals/facts), contradicts canon, or admits an unresolved plot hole.",
      },
    };
    questions["category"] = {
      type: "choice",
      instructions: "Select the primary issue category, or 'none' if PASS.",
      criteria: {
        weak_override:
          "Override justification is weak, hand-wavy, or contradicts the stated canon law/facts.",
        ungrounded_excuse:
          "Justification invents a motive, trait, or offscreen explanation that has no basis in the declared bios, goals, facts, or scene events.",
        epistemic_leak:
          "Involves a character knowing or acting on information they should not have.",
        ooc: "Involves out-of-character behavior.",
        none: "No issue; justification is grounded and holds cleanly.",
      },
    };
    questions["severity"] = {
      type: "score",
      instructions: "Rate the severity of the continuity problem in this override.",
      criteria: [
        "Clean: no continuity issue.",
        "Warning: borderline or weakly grounded justification.",
        "Failure: clear canon contradiction, ungrounded excuse, or unaddressed plot hole.",
      ],
    };
    questions["is_weak_override"] = {
      type: "noul",
      instructions:
        "Is the author's justification weak, hand-wavy, or contradictory to the canon facts and state diff? (Direct visual observation at the same location, self-authored actions, and established magical powers are legitimate justifications.)",
    };
    questions["is_grounded_in_canon"] = {
      type: "noul",
      instructions:
        "Is the author's justification genuinely grounded in the declared character bios, goals, traits, canon facts, or observable physical events shown in the state diff—rather than an invented motive or convenient excuse with no basis in the provided canon? (Note: self-authored actions, direct observation at the same location, and established powers count as grounded; unmentioned emotional motives like 'hesitates out of pride' that never appear in bio/goal/facts do NOT.)",
    };
    questions["has_plausible_defense"] = {
      type: "noul",
      instructions:
        "Is there a strong, narratively coherent in-universe defense grounded in the provided canon supporting this override?",
    };
    if (includeCitations) {
      appendCitationQuestions(item, questions, factKeyMap, entityKeyMap);
    }
  } else if (item.kind === "scene") {
    const hasAllows = item.allows.length > 0;
    const timelineNote =
      item.timeline === "flashforward"
        ? " Note: this is an isolated FLASHFORWARD teaser scene — jumping ahead in time without showing the intervening travel or setup is expected narrative structure; only flag contradictions internal to the teaser."
        : item.timeline === "flashback"
          ? " Note: this is an isolated FLASHBACK scene — jumping back in time without showing the transition from the present is expected narrative structure; only flag contradictions internal to the flashback."
          : item.timeline === "recount"
            ? " Note: this is a subjective RECOUNT scene narrated by a witness — it may intentionally diverge from objective canon without altering the main timeline."
            : "";
    questions["verdict"] = {
      type: "choice",
      instructions:
        `Audit the scene strictly for genuine plot holes and causality breaks (NOT trivial CinemaSins nitpicks). Use the chronological scene step log (including intra-scene round-trip movements and 'action' descriptions), participant 2nd-order beliefs, relation history, and open unresolved setups to trace what actually happened in order. Routine everyday travel (going home, to school, work, hospital, or a store) is PASS.${timelineNote} Flag WARN/FAIL for: (1) idiot_plot: a character has an explicit goal plus immediate means/power/opportunity and inexplicably fails to act; (2) unexplained_arrival: a character suddenly arrives at a critical/secret/remote location with no prior knowledge or cause; (3) convenient_coincidence: blatant Deus ex Machina or unearned rescue/outcome without prior setup; (4) unexplained_shift: abrupt death, alliance flip, major state/relation change contradicting recent relation history, or an 'action' that contradicts declared character/item state (e.g. firing a weapon while armed=false or using an item they do not possess); or (5) an ungrounded author 'allow' excuse.`,
      criteria: {
        PASS: "Scene transitions, actions, arrivals, and character decisions are causally coherent and consistent with declared state (routine everyday movements between normal locations are PASS).",
        WARN: "Minor causality gap, slightly abrupt transition, or borderline justification worth author review.",
        FAIL: "Clear idiot plot, unexplained arrival in a critical/remote scene, blatant convenient coincidence, sudden unexplained death/shift, action contradicting state, or an ungrounded 'allow' excuse.",
      },
    };
    questions["category"] = {
      type: "choice",
      instructions: "Select the primary scene-level continuity issue, or 'none' if PASS.",
      criteria: {
        idiot_plot:
          "A character has an explicit goal and the immediate means/items/power/opportunity to achieve it in this scene, yet inexplicably fails to act.",
        unexplained_arrival:
          "A character suddenly arrives at a critical, secret, or remote location from somewhere else with no prior knowledge, summons, or causal explanation.",
        convenient_coincidence:
          "An unearned convenient coincidence or Deus ex Machina resolves or escalates the scene without prior setup.",
        unexplained_shift:
          "An abrupt death, betrayal, alliance flip, ownership change, or major state change happens with zero narrative bridge or dialogue.",
        ...(hasAllows
          ? {
              ungrounded_excuse:
                "The author's 'allow' justification invents a motive or explanation with no basis in the declared bios, goals, traits, or canon facts.",
            }
          : {}),
        none: "No genuine scene-level continuity issue.",
      },
    };
    questions["severity"] = {
      type: "score",
      instructions:
        "Rate the severity of genuine causality or plot-logic issues in this scene (0 for routine everyday transitions).",
      criteria: [
        "Clean: coherent scene or routine everyday transition.",
        "Warning: noticeable gap, abrupt cut, or weakly grounded justification.",
        "Failure: blatant idiot plot, unexplained critical arrival, convenient coincidence, or sudden unexplained death/shift.",
      ],
    };
    questions["has_idiot_plot"] = {
      type: "noul",
      instructions:
        "Does a character in this scene clearly fail to act on their explicit goal despite holding the immediate means, power, or opportunity to do so?",
    };
    questions["has_unexplained_arrival"] = {
      type: "noul",
      instructions:
        "Does a character abruptly arrive at a critical, remote, or secret location (e.g. a desert showdown, villain lair, trap) with no prior knowledge or plausible causal explanation shown? (Ignore routine travel home, to school, work, hospital, or a store.)",
    };
    questions["has_convenient_coincidence"] = {
      type: "noul",
      instructions:
        "Does the scene rely on a blatant unearned coincidence or Deus ex Machina without prior setup?",
    };
    questions["has_unexplained_shift"] = {
      type: "noul",
      instructions:
        "Does a major irreversible event (such as a character dying, losing everything, or suddenly changing sides) happen abruptly with zero dialogue, action bridge, or explanation?",
    };
    if (hasAllows) {
      questions["is_grounded_in_canon"] = {
        type: "noul",
        instructions:
          "Are the author's 'allow' justification(s) genuinely grounded in the declared character bios, goals, traits, canon facts, or prior events—rather than invented excuses with no basis in the provided canon?",
      };
    }
    questions["has_plausible_defense"] = {
      type: "noul",
      instructions:
        "Is there a strong, plausible in-universe reading where this scene's arrivals, state changes, and character decisions make causal sense?",
    };
    if (includeCitations) {
      appendCitationQuestions(item, questions, factKeyMap, entityKeyMap);
    }
  } else {
    const hasOocAllows = Boolean(item.allows && item.allows.length > 0);
    questions["verdict"] = {
      type: "choice",
      instructions:
        "Evaluate ONLY the target Dialogue line itself against speaker knowledge, 2nd-order beliefs (what speaker thinks others know), speaker relations (and their last change), factions/resources, persona masks, bio, goal, item ownership, Item states (custom) (e.g. sealed/tampered), monitored/nearby characters, Prior actions & dialogue, and scene state. Do NOT penalize this dialogue line for prior canon overrides listed as context.",
      criteria: {
        PASS: "The target dialogue line itself is consistent with speaker knowledge, item states, prior actions, bio/goal/traits, and scene state.",
        WARN: "The target dialogue line has minor ambiguity or borderline tension worth author review.",
        FAIL: "The target dialogue line clearly leaks information the speaker is Unaware of / contradicts item states or epistemic state, or clearly breaks character.",
      },
    };
    questions["category"] = {
      type: "choice",
      instructions:
        "Classify the primary continuity issue in the target Dialogue line itself, or 'none' if consistent.",
      criteria: {
        epistemic_leak:
          "Speaker mentions, reveals, or relies on facts they are Unaware of or should not know.",
        ooc: "Dialogue clearly contradicts the speaker's bio, goal, traits, or emotional state.",
        ...(hasOocAllows
          ? {
              ungrounded_excuse:
                "The author's 'allow ooc' justification invents a motive with no basis in the declared bio, goal, or canon facts.",
            }
          : {}),
        none: "No continuity issue in this dialogue line.",
      },
    };
    questions["severity"] = {
      type: "score",
      instructions:
        "Rate the continuity violation severity of ONLY the target Dialogue line.",
      criteria: [
        "Clean: dialogue line is fully consistent with speaker knowledge and bio.",
        "Warning: minor tension or ambiguous phrasing in this dialogue line.",
        "Failure: clear epistemic leak or severe out-of-character break in this dialogue line.",
      ],
    };
    questions["has_epistemic_leak"] = {
      type: "noul",
      instructions:
        "Does the target Dialogue line itself reveal or rely on information that the speaker is marked Unaware of, or contradict the speaker's 2nd-order beliefs about what listeners know?",
    };
    questions["is_out_of_character"] = {
      type: "noul",
      instructions:
        "Does the target Dialogue line contradict the speaker's bio, goal, traits, current state, or recent relation history with the characters present?",
    };
    if (hasOocAllows) {
      questions["is_grounded_in_canon"] = {
        type: "noul",
        instructions:
          "Is the author's 'allow ooc' justification genuinely grounded in the speaker's declared bio, goal, traits, or canon facts—rather than an invented excuse with no basis in the provided canon?",
      };
    }
    questions["has_plausible_defense"] = {
      type: "noul",
      instructions:
        "Is there a strong, plausible in-universe reading where the target Dialogue line has no continuity error?",
    };
    if (includeCitations) {
      appendCitationQuestions(item, questions, factKeyMap, entityKeyMap);
    }
  }

  return { request: { model, input, questions }, factKeyMap, entityKeyMap };
}

/**
 * Builds a Gemini Decisions API request (noul / choice / score) from a Kanon AuditItem.
 */
export function buildDecisionsRequest(
  item: AuditItem,
  model = DEFAULT_DECISIONS_MODEL,
): DecisionsRequest {
  return buildDecisionsRequestWithMaps(item, model).request;
}

function fmtPct(prob: number): string {
  return `${(prob * 100).toFixed(1)}%`;
}

function truncateText(text: string, max = 110): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

function isVerdict(v: string): v is AuditVerdict {
  return v === "PASS" || v === "WARN" || v === "FAIL";
}

function isCategory(c: string): c is AuditCategory {
  return (AUDIT_CATEGORIES as readonly string[]).includes(c);
}

function isProbRecord(value: unknown): value is Record<string, number> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getFiniteProb(record: Record<string, number> | undefined, key: string, fallback = 0): number {
  if (!record) return fallback;
  const val = getOwn(record, key);
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

/**
 * Deterministically converts a Gemini Decisions API probability response into a
 * Kanon AuditReceipt in exact skeptical field order (guaranteed cage-compatible).
 * Throws if required answers are missing or malformed so AuditRunner marks unreliable.
 */
export function decisionsResponseToReceipt(
  item: AuditItem,
  response: DecisionsApiResponse,
  model = DEFAULT_DECISIONS_MODEL,
  citationThreshold = DEFAULT_CITATION_THRESHOLD,
  failThreshold = DEFAULT_FAIL_THRESHOLD,
  factKeyMap?: ReadonlyMap<string, string>,
  entityKeyMap?: ReadonlyMap<string, string>,
): AuditReceipt {
  const answers = response.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new Error("Gemini Decisions API response malformed: missing 'answers' object.");
  }

  const verdictAns = getOwn(answers, "verdict");
  const categoryAns = getOwn(answers, "category");
  const severityAns = getOwn(answers, "severity");
  const defenseAns = getOwn(answers, "has_plausible_defense");

  if (!verdictAns || verdictAns.type !== "choice" || !isVerdict(verdictAns.choice)) {
    throw new Error("Gemini Decisions API response malformed: missing valid 'verdict' choice answer.");
  }
  if (!categoryAns || categoryAns.type !== "choice" || !isCategory(categoryAns.choice)) {
    throw new Error("Gemini Decisions API response malformed: missing valid 'category' choice answer.");
  }
  if (!severityAns || severityAns.type !== "score" || !Number.isFinite(severityAns.score)) {
    throw new Error("Gemini Decisions API response malformed: missing valid 'severity' score answer.");
  }
  if (!defenseAns || defenseAns.type !== "noul" || !Number.isFinite(defenseAns.noul)) {
    throw new Error("Gemini Decisions API response malformed: missing valid 'has_plausible_defense' noul answer.");
  }

  const verdictProbs = isProbRecord(verdictAns.probabilities) ? verdictAns.probabilities : undefined;
  const categoryProbs = isProbRecord(categoryAns.probabilities) ? categoryAns.probabilities : undefined;
  const safeVerdictConf = Number.isFinite(verdictAns.confidence) ? verdictAns.confidence : 0;
  const safeCategoryConf = Number.isFinite(categoryAns.confidence) ? categoryAns.confidence : 0;

  const pPass = getFiniteProb(verdictProbs, "PASS", 0);
  const pWarn = getFiniteProb(verdictProbs, "WARN", 0);
  const pFail = getFiniteProb(
    verdictProbs,
    "FAIL",
    verdictAns.choice === "FAIL" ? safeVerdictConf : 0,
  );

  let verdict: AuditVerdict = verdictAns.choice;
  let downgradedFromFail = false;
  if (verdict === "FAIL" && pFail < failThreshold) {
    verdict = "WARN";
    downgradedFromFail = true;
  }

  const leakAns = getOwn(answers, "has_epistemic_leak");
  const oocAns = getOwn(answers, "is_out_of_character");
  const weakOvAns = getOwn(answers, "is_weak_override");
  const groundedAns = getOwn(answers, "is_grounded_in_canon");
  const idiotPlotAns = getOwn(answers, "has_idiot_plot");
  const unexpArrivalAns = getOwn(answers, "has_unexplained_arrival");
  const convCoincAns = getOwn(answers, "has_convenient_coincidence");
  const unexpShiftAns = getOwn(answers, "has_unexplained_shift");

  const safeNoul = (a: DecisionsAnswer | undefined): number =>
    a && typeof a === "object" && a.type === "noul" && Number.isFinite(a.noul) ? a.noul : 0;
  const leakProb = safeNoul(leakAns);
  const oocProb = safeNoul(oocAns);
  const weakOvProb = safeNoul(weakOvAns);
  const groundedProb =
    groundedAns && typeof groundedAns === "object" && groundedAns.type === "noul" && Number.isFinite(groundedAns.noul)
      ? groundedAns.noul
      : null;
  const idiotPlotProb = safeNoul(idiotPlotAns);
  const unexpArrivalProb = safeNoul(unexpArrivalAns);
  const convCoincProb = safeNoul(convCoincAns);
  const unexpShiftProb = safeNoul(unexpShiftAns);

  // Monotonic ungrounded escalation:
  // For dialogue items, scene-level `allow ooc` excuses only apply when the dialogue itself shows an OOC signal.
  const dialogueHasOocSignal = item.kind !== "dialogue" || oocProb >= 0.45 || verdict !== "PASS";
  let ungroundedEscalation = false;
  if (groundedProb !== null && groundedProb <= 0.45 && dialogueHasOocSignal) {
    const shouldFail = groundedProb <= 0.25 && (pFail >= 0.25 || weakOvProb >= 0.55);
    if (verdict === "PASS") {
      verdict = shouldFail ? "FAIL" : "WARN";
      ungroundedEscalation = true;
    } else if (verdict === "WARN" && shouldFail) {
      verdict = "FAIL";
      downgradedFromFail = false;
      ungroundedEscalation = true;
    }
  }

  let category: AuditCategory;
  if (verdict === "PASS") {
    category = "none";
  } else if (
    ungroundedEscalation ||
    (groundedProb !== null && groundedProb <= 0.45 && dialogueHasOocSignal && categoryAns.choice === "none")
  ) {
    category =
      item.kind === "override" && weakOvProb >= 0.55 ? "weak_override" : "ungrounded_excuse";
  } else if (categoryAns.choice !== "none") {
    category = categoryAns.choice;
  } else {
    const candidates: [AuditCategory, number][] = [];
    for (const key of Object.keys(categoryProbs ?? {})) {
      if (key !== "none" && isCategory(key)) {
        candidates.push([key, getFiniteProb(categoryProbs, key, 0)]);
      }
    }
    candidates.sort((a, b) => b[1] - a[1]);
    if (candidates.length > 0 && candidates[0]![1] > 0) {
      category = candidates[0]![0];
    } else if (item.kind === "override") {
      category = groundedProb !== null && groundedProb <= 0.45 ? "ungrounded_excuse" : "weak_override";
    } else if (item.kind === "scene") {
      const sceneSignals: [AuditCategory, number][] = [
        ["idiot_plot", idiotPlotProb],
        ["unexplained_arrival", unexpArrivalProb],
        ["convenient_coincidence", convCoincProb],
        ["unexplained_shift", unexpShiftProb],
      ];
      sceneSignals.sort((a, b) => b[1] - a[1]);
      category = sceneSignals[0]![0];
    } else {
      category = leakProb >= oocProb ? "epistemic_leak" : "ooc";
    }
  }

  const allowedFacts = extractAllowedFacts(item);
  const visibleEntities = extractVisibleEntities(item);

  const factHits: [string, number][] = [];
  const entityHits: [string, number][] = [];
  for (const [key, ans] of Object.entries(answers)) {
    if (!hasOwn(answers, key) || !ans || typeof ans !== "object" || ans.type !== "noul" || !Number.isFinite(ans.noul)) {
      continue;
    }
    if (key.startsWith(FACT_PREFIX)) {
      const factId = factKeyMap?.get(key) ?? key.slice(FACT_PREFIX.length);
      if (allowedFacts.has(factId) && ans.noul >= citationThreshold) {
        factHits.push([factId, ans.noul]);
      }
    } else if (key.startsWith(ENTITY_PREFIX)) {
      const entId = entityKeyMap?.get(key) ?? key.slice(ENTITY_PREFIX.length);
      if (visibleEntities.has(entId) && ans.noul >= citationThreshold) {
        entityHits.push([entId, ans.noul]);
      }
    }
  }
  factHits.sort((a, b) => b[1] - a[1]);
  entityHits.sort((a, b) => b[1] - a[1]);

  const cited_facts = factHits.map(([id]) => id);
  const cited_entities = entityHits.map(([id]) => id);

  const tensions_found: string[] = [];
  if (verdict !== "PASS") {
    if (downgradedFromFail && verdict === "WARN") {
      tensions_found.push(
        `Low-confidence FAIL downgraded to WARN (p_fail=${fmtPct(pFail)} < ${fmtPct(failThreshold)}).`,
      );
    }
    if (groundedProb !== null && groundedProb <= 0.45 && dialogueHasOocSignal) {
      tensions_found.push(
        `Justification not grounded in canon (is_grounded_in_canon=${fmtPct(groundedProb)}).`,
      );
    }
    if (item.kind === "override" && weakOvProb >= 0.5) {
      tensions_found.push(`Weak/contradictory override justification (p=${fmtPct(weakOvProb)}).`);
    }
    if (item.kind === "dialogue" && leakProb >= 0.5) {
      tensions_found.push(`Epistemic leak detected (p=${fmtPct(leakProb)}).`);
    }
    if (item.kind === "dialogue" && oocProb >= 0.5) {
      tensions_found.push(`Out-of-character signal detected (p=${fmtPct(oocProb)}).`);
    }
    if (item.kind === "scene") {
      if (idiotPlotProb >= 0.5) {
        tensions_found.push(`Idiot plot detected (p=${fmtPct(idiotPlotProb)}).`);
      }
      if (unexpArrivalProb >= 0.5) {
        tensions_found.push(`Unexplained arrival detected (p=${fmtPct(unexpArrivalProb)}).`);
      }
      if (convCoincProb >= 0.5) {
        tensions_found.push(`Convenient coincidence detected (p=${fmtPct(convCoincProb)}).`);
      }
      if (unexpShiftProb >= 0.5) {
        tensions_found.push(`Unexplained shift detected (p=${fmtPct(unexpShiftProb)}).`);
      }
    }
    if (factHits.length > 0) {
      tensions_found.push(
        `Implicated fact(s): ${factHits.slice(0, 3).map(([id, p]) => `${id} (${fmtPct(p)})`).join(", ")}.`,
      );
    }
    tensions_found.push(`Calibrated severity score: ${severityAns.score.toFixed(2)} / 2.00.`);
  }

  const outTokens = response.usage?.total_output_tokens ?? 0;
  const categoryProb =
    category === categoryAns.choice
      ? getFiniteProb(categoryProbs, category, safeCategoryConf)
      : getFiniteProb(categoryProbs, category, 0);
  const groundedSuffix =
    groundedProb !== null ? `, is_grounded_in_canon=${fmtPct(groundedProb)}` : "";

  const defense_argument = `plausible_defense=${fmtPct(defenseAns.noul)}${groundedSuffix} | verdict_probs: PASS=${fmtPct(pPass)}, WARN=${fmtPct(pWarn)}, FAIL=${fmtPct(pFail)}`;

  const primarySignal =
    item.kind === "override"
      ? `is_weak_override=${fmtPct(weakOvProb)}${groundedSuffix}`
      : item.kind === "scene"
        ? `idiot_plot=${fmtPct(idiotPlotProb)}, unexplained_arrival=${fmtPct(unexpArrivalProb)}, coincidence=${fmtPct(convCoincProb)}, shift=${fmtPct(unexpShiftProb)}${groundedSuffix}`
        : `has_epistemic_leak=${fmtPct(leakProb)}, is_out_of_character=${fmtPct(oocProb)}${groundedSuffix}`;

  const downgradeNote =
    downgradedFromFail && verdict === "WARN"
      ? " (downgraded from FAIL)"
      : ungroundedEscalation
        ? " (escalated: ungrounded excuse)"
        : "";
  const metrics =
    `[${model}, output_tokens=${outTokens}] verdict=${verdict}${downgradeNote} (${fmtPct(safeVerdictConf)}), ` +
    `category=${category} (${fmtPct(categoryProb)}), severity=${severityAns.score.toFixed(2)}/2.00, ${primarySignal}.`;

  let explanation: string;
  if (item.kind === "dialogue") {
    const speakerLabel = item.spokenAs ?? item.speaker.id;
    const topFactHit = factHits[0];
    const topFactMeta = topFactHit
      ? item.relevantFacts.find((f) => f.id === topFactHit[0])
      : undefined;
    const factDetail = topFactMeta
      ? ` | ${topFactMeta.id} (speaker=${topFactMeta.speakerKnowledge}, truth=${topFactMeta.truth}: "${truncateText(topFactMeta.description, 90)}")`
      : "";
    explanation =
      `${speakerLabel} ("${truncateText(item.text, 90)}") -> ${verdict}${downgradeNote} (${category}, ${fmtPct(categoryProb)})${factDetail} ${metrics}`;
  } else if (item.kind === "scene") {
    const topFactHit = factHits[0];
    const topFactMeta = topFactHit
      ? item.relevantFacts.find((f) => f.id === topFactHit[0])
      : undefined;
    const factDetail = topFactMeta
      ? ` | ${topFactMeta.id} (truth=${topFactMeta.truth}: "${truncateText(topFactMeta.description, 90)}")`
      : "";
    explanation =
      `Scene "${item.scene}" -> ${verdict}${downgradeNote} (${category}, ${fmtPct(categoryProb)})${factDetail} ${metrics}`;
  } else {
    const topFactHit = factHits[0];
    const topFactMeta = topFactHit
      ? item.relevantFacts.find((f) => f.id === topFactHit[0])
      : undefined;
    const factDetail = topFactMeta
      ? ` | ${topFactMeta.id} (truth=${topFactMeta.truth}: "${truncateText(topFactMeta.description, 90)}")`
      : "";
    explanation =
      `Override ${item.lawId} ("${truncateText(item.reason, 90)}") -> ${verdict}${downgradeNote} (${category}, ${fmtPct(categoryProb)})${factDetail} ${metrics}`;
  }

  // Return keys in exact SKEPTICAL_SCHEMA_FIELD_ORDER.
  return {
    tensions_found,
    defense_argument,
    cited_facts,
    cited_entities,
    category,
    verdict,
    explanation,
  };
}

function extractDecisionMetrics(response: DecisionsApiResponse): AuditItemMetrics {
  const answers = response.answers;
  const metrics: AuditItemMetrics = {};
  if (answers && typeof answers === "object") {
    const verdictAns = getOwn(answers, "verdict");
    if (verdictAns && verdictAns.type === "choice" && isProbRecord(verdictAns.probabilities)) {
      const pPass = getOwn(verdictAns.probabilities, "PASS");
      const pWarn = getOwn(verdictAns.probabilities, "WARN");
      const pFail = getOwn(verdictAns.probabilities, "FAIL");
      if (typeof pPass === "number" && Number.isFinite(pPass)) metrics.pPass = pPass;
      if (typeof pWarn === "number" && Number.isFinite(pWarn)) metrics.pWarn = pWarn;
      if (typeof pFail === "number" && Number.isFinite(pFail)) metrics.pFail = pFail;
    }
    const sevAns = getOwn(answers, "severity");
    if (sevAns && sevAns.type === "score" && Number.isFinite(sevAns.score)) {
      metrics.severity = sevAns.score;
    }
    const gAns = getOwn(answers, "is_grounded_in_canon");
    if (gAns && gAns.type === "noul" && Number.isFinite(gAns.noul)) {
      metrics.isGroundedInCanon = gAns.noul;
    }
    const dAns = getOwn(answers, "has_plausible_defense");
    if (dAns && dAns.type === "noul" && Number.isFinite(dAns.noul)) {
      metrics.hasPlausibleDefense = dAns.noul;
    }
  }
  if (response.usage) {
    if (typeof response.usage.total_input_tokens === "number") {
      metrics.inputTokens = response.usage.total_input_tokens;
    }
    if (typeof response.usage.total_tokens === "number") {
      metrics.totalTokens = response.usage.total_tokens;
    }
  }
  return metrics;
}

export class GeminiDecisionsProvider implements AuditProvider {
  readonly name = "gemini-decisions";
  readonly model: string;

  private readonly keyPool: RateLimitedKeyPool;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly timeoutMs: number;
  private readonly citationThreshold: number;
  private readonly failThreshold: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly useJitter: boolean;
  private readonly onEvent?: (event: ProviderLogEvent) => void;

  constructor(options: GeminiDecisionsProviderOptions) {
    let virtualNowMs = Date.now();
    const customSleep = options.sleepImpl;
    const trackedSleep: (ms: number, signal?: AbortSignal) => Promise<void> = customSleep
      ? async (ms: number): Promise<void> => {
          await customSleep(ms);
          virtualNowMs += ms;
        }
      : abortableSleep;

    if (options.keyPool) {
      this.keyPool = options.keyPool;
    } else {
      const keys = options.apiKeys
        ? parseApiKeys(options.apiKeys.join(","), options.apiKey)
        : parseApiKeys(undefined, options.apiKey);
      if (keys.length === 0) {
        throw new Error("GEMINI_API_KEY is missing or empty.");
      }
      this.keyPool = new RateLimitedKeyPool({
        apiKeys: keys,
        ...(options.rpmLimit !== undefined ? { rpmPerKey: options.rpmLimit } : {}),
        ...(options.tpmLimit !== undefined ? { tpmPerKey: options.tpmLimit } : {}),
        ...(customSleep ? { nowMs: () => virtualNowMs } : {}),
        sleepImpl: trackedSleep,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      });
    }
    this.model = options.model?.trim() || DEFAULT_DECISIONS_MODEL;
    this.baseUrl = (options.baseUrl?.trim() || DEFAULT_DECISIONS_BASE_URL).replace(/\/+$/, "");
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 6));
    this.initialRetryDelayMs = Math.max(0, Math.floor(options.initialRetryDelayMs ?? 800));
    this.timeoutMs = Math.max(1000, Math.floor(options.timeoutMs ?? 60_000));
    this.citationThreshold = options.citationThreshold ?? DEFAULT_CITATION_THRESHOLD;
    this.failThreshold = options.failThreshold ?? DEFAULT_FAIL_THRESHOLD;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.useJitter = customSleep === undefined;
    this.sleepImpl = trackedSleep;
    if (options.onEvent) this.onEvent = options.onEvent;
  }

  async auditItem(
    item: AuditItem,
    promptVersion: string,
    outerSignal?: AbortSignal,
  ): Promise<string> {
    const res = await this.auditItemWithMetrics(item, promptVersion, outerSignal);
    return res.raw as string;
  }

  /**
   * Sends a raw Gemini Decisions API request (reusing key pool, retries, and rate limits).
   * Used by `kanon verify-source` Layer 2 with 0 output tokens.
   */
  async runDecisionsRequest(
    request: DecisionsRequest,
    outerSignal?: AbortSignal,
  ): Promise<DecisionsApiResponse> {
    return await this.sendDecisionsRequest(JSON.stringify(request), outerSignal);
  }

  private async sendDecisionsRequest(
    bodyJson: string,
    outerSignal?: AbortSignal,
  ): Promise<DecisionsApiResponse> {
    const endpoint = `${this.baseUrl}/decisions`;
    const estTokens = estimateRequestTokens(bodyJson);

    let lastError: Error | null = null;
    const maxAttempts = this.maxRetries + Math.max(0, this.keyPool.size - 1);

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (outerSignal?.aborted) {
        throw new Error("Audit aborted by caller.");
      }

      const lease = await this.keyPool.acquire(estTokens, outerSignal);
      const timeoutCtrl = new AbortController();
      const timeoutId = setTimeout(() => timeoutCtrl.abort(), this.timeoutMs);
      const onOuterAbort = (): void => timeoutCtrl.abort();
      outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

      try {
        const response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": lease.key,
          },
          body: bodyJson,
          signal: timeoutCtrl.signal,
        });

        const rawText = await response.text();
        let parsed: DecisionsApiResponse | null = null;
        try {
          parsed = JSON.parse(rawText) as DecisionsApiResponse;
        } catch {
          parsed = null;
        }

        if (!response.ok) {
          lease.release(0);
          const apiMessage = parsed?.error?.message
            ? redactSecrets(parsed.error.message, this.keyPool.secrets)
            : redactSecrets(rawText.slice(0, 300), this.keyPool.secrets);
          const err = new Error(`Gemini Decisions HTTP ${response.status}: ${apiMessage}`);
          const isBadKey =
            response.status === 401 ||
            response.status === 403 ||
            (response.status === 400 && /API_KEY_INVALID|API key not valid/i.test(apiMessage));
          if (isBadKey) {
            this.keyPool.retireKey(lease.keyIndex);
            if (this.keyPool.hasActiveKeys() && attempt < maxAttempts) {
              lastError = err;
              continue;
            }
            throw err;
          }
          const retryable = response.status === 429 || response.status >= 500;
          if (retryable && attempt < maxAttempts) {
            lastError = err;
            const redactedRaw = redactSecrets(rawText, this.keyPool.secrets);
            const parsedDelay = parseRetryDelayMs(response.headers.get("retry-after"), redactedRaw);
            if (response.status === 429) {
              const isDaily = /per\s*day|daily\s*quota/i.test(apiMessage);
              this.keyPool.reportRateLimit(lease.keyIndex, parsedDelay, isDaily);
              if (isDaily && !this.keyPool.hasActiveKeys()) {
                throw new Error(`All API keys in the pool exhausted their daily quota: ${apiMessage}`);
              }
              continue;
            }
            const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
            const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
            const delayMs = parsedDelay !== null ? parsedDelay : expDelay + jitter;
            this.onEvent?.({
              type: "retry",
              attempt: attempt + 1,
              maxAttempts,
              delayMs,
              reason: `HTTP ${response.status}`,
            });
            await this.sleepImpl(delayMs, outerSignal);
            continue;
          }
          throw err;
        }

        if (!parsed) {
          lease.release(0);
          throw new Error("Gemini Decisions API returned non-JSON response envelope.");
        }

        lease.release(parsed.usage?.total_tokens);
        this.keyPool.reportSuccess(lease.keyIndex);
        return parsed;
      } catch (err) {
        if (outerSignal?.aborted) {
          lease.cancel();
          throw new Error("Audit aborted by caller.");
        }
        if (timeoutCtrl.signal.aborted && !outerSignal?.aborted) {
          lease.cancel();
          const timeoutErr = new Error(`Gemini Decisions API request timed out after ${this.timeoutMs}ms.`);
          if (attempt < maxAttempts) {
            lastError = timeoutErr;
            const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
            const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
            const delayMs = expDelay + jitter;
            this.onEvent?.({ type: "timeout", attempt: attempt + 1, timeoutMs: this.timeoutMs });
            this.onEvent?.({
              type: "retry",
              attempt: attempt + 1,
              maxAttempts,
              delayMs,
              reason: "timeout",
            });
            await this.sleepImpl(delayMs, outerSignal);
            continue;
          }
          throw timeoutErr;
        }
        lease.release(0);
        const safeErr =
          err instanceof Error
            ? new Error(redactSecrets(err.message, this.keyPool.secrets))
            : new Error(redactSecrets(String(err), this.keyPool.secrets));

        if (
          safeErr.message.startsWith("Gemini Decisions HTTP ") ||
          safeErr.message.startsWith("All API keys in the pool") ||
          safeErr.message.startsWith("Gemini Decisions API response malformed")
        ) {
          throw safeErr;
        }
        if (attempt < maxAttempts) {
          lastError = safeErr;
          const expDelay = this.initialRetryDelayMs * 2 ** Math.min(attempt, 6);
          const jitter = this.useJitter ? Math.floor(Math.random() * 250) : 0;
          const delayMs = expDelay + jitter;
          this.onEvent?.({
            type: "retry",
            attempt: attempt + 1,
            maxAttempts,
            delayMs,
            reason: safeErr.message,
          });
          await this.sleepImpl(delayMs, outerSignal);
          continue;
        }
        throw safeErr;
      } finally {
        clearTimeout(timeoutId);
        outerSignal?.removeEventListener("abort", onOuterAbort);
      }
    }

    throw lastError ?? new Error("Gemini Decisions API request failed after retries.");
  }

  async auditItemWithMetrics(
    item: AuditItem,
    _promptVersion: string,
    outerSignal?: AbortSignal,
  ): Promise<AuditProviderCallResult> {
    // Pass 1: judgment questions only (skip fact__/entity__ citations unless WARN/FAIL)
    const pass1Built = buildDecisionsRequestWithMaps(item, this.model, { includeCitations: false });
    const pass1 = await this.sendDecisionsRequest(JSON.stringify(pass1Built.request), outerSignal);

    const prelimReceipt = decisionsResponseToReceipt(
      item,
      pass1,
      this.model,
      this.citationThreshold,
      this.failThreshold,
      pass1Built.factKeyMap,
      pass1Built.entityKeyMap,
    );

    const alreadyHasCitations = Object.keys(pass1.answers ?? {}).some(
      (k) => k.startsWith(FACT_PREFIX) || k.startsWith(ENTITY_PREFIX),
    );

    if (prelimReceipt.verdict === "PASS" || alreadyHasCitations) {
      const metrics = extractDecisionMetrics(pass1);
      return { raw: JSON.stringify(prelimReceipt), metrics };
    }

    // Pass 2 (conditional): request fact__/entity__ citations only for WARN/FAIL items
    const citeBuilt = buildCitationRequestWithMaps(item, this.model);
    if (Object.keys(citeBuilt.request.questions).length === 0) {
      const metrics = extractDecisionMetrics(pass1);
      return { raw: JSON.stringify(prelimReceipt), metrics };
    }

    const pass2 = await this.sendDecisionsRequest(JSON.stringify(citeBuilt.request), outerSignal);
    const merged: DecisionsApiResponse = {
      answers: { ...(pass1.answers ?? {}), ...(pass2.answers ?? {}) },
      usage: {
        total_tokens: (pass1.usage?.total_tokens ?? 0) + (pass2.usage?.total_tokens ?? 0),
        total_input_tokens:
          (pass1.usage?.total_input_tokens ?? 0) + (pass2.usage?.total_input_tokens ?? 0),
        total_output_tokens:
          (pass1.usage?.total_output_tokens ?? 0) + (pass2.usage?.total_output_tokens ?? 0),
      },
    };
    const finalReceipt = decisionsResponseToReceipt(
      item,
      merged,
      this.model,
      this.citationThreshold,
      this.failThreshold,
      citeBuilt.factKeyMap,
      citeBuilt.entityKeyMap,
    );
    const metrics = extractDecisionMetrics(merged);
    return { raw: JSON.stringify(finalReceipt), metrics };
  }
}
