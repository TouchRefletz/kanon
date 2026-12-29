import { canonicalStringify } from "./canonicalJson.js";
import type { CompileResult } from "./compiler.js";
import { formatMinutesAsClock } from "./engine/clock.js";
import { getOwn } from "./safeRecord.js";

export type StoryGraphKind = "all" | "timeline" | "locations" | "knowledge" | "setups";
export type StoryGraphFormat = "mermaid" | "dot" | "json";

export interface GraphNode {
  id: string;
  label: string;
  group: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  label: string;
  style?: "solid" | "dashed";
}

export interface StorySubgraph {
  kind: Exclude<StoryGraphKind, "all">;
  title: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface StoryGraphData {
  schemaVersion: "kanon.graph.v1";
  file: string;
  graphs: StorySubgraph[];
}

function escapeMermaid(s: string): string {
  return s.replace(/"/g, "'").replace(/\r?\n/g, " ");
}

function escapeDot(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

function safeId(prefix: string, raw: string): string {
  return `${prefix}_${raw.replace(/[^A-Za-z0-9_]/g, "_")}`;
}

export function buildStoryGraph(
  compileResult: CompileResult,
  kind: StoryGraphKind = "all",
): StoryGraphData {
  const checked = compileResult.checked;
  if (!checked) {
    return { schemaVersion: "kanon.graph.v1", file: compileResult.file, graphs: [] };
  }
  const graphs: StorySubgraph[] = [];
  const lastSnap =
    compileResult.snapshots[compileResult.snapshots.length - 1] ?? checked.initialSnapshot;

  // 1. Timeline
  if (kind === "all" || kind === "timeline") {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const sceneNodeIds: string[] = [];
    const lastSceneNodeIdByName = new Map<string, string>();
    for (let i = 0; i < checked.scenes.length; i++) {
      const sc = checked.scenes[i]!;
      const nodeId = safeId(`sc_${String(i).padStart(2, "0")}`, sc.name);
      sceneNodeIds.push(nodeId);
      const iv = getOwn(compileResult.sceneIntervals ?? {}, sc.name);
      const timeStr = iv
        ? ` [${formatMinutesAsClock(iv.startMin)}-${formatMinutesAsClock(iv.endMin)}]`
        : sc.atTime
          ? ` [${sc.atTime.raw}]`
          : "";
      const tlStr = sc.timeline !== "main" ? ` (${sc.timeline})` : "";
      nodes.push({
        id: nodeId,
        label: `${sc.name}${tlStr}${timeStr}`,
        group: sc.timeline,
      });
      if (sc.after) {
        edges.push({
          from:
            lastSceneNodeIdByName.get(sc.after.sceneName) ??
            safeId("sc", sc.after.sceneName),
          to: nodeId,
          label: sc.after.offsetMinutes > 0 ? `after +${sc.after.offsetMinutes}m` : "after",
          style: "solid",
        });
      } else if (sc.concurrentWith) {
        edges.push({
          from:
            lastSceneNodeIdByName.get(sc.concurrentWith.sceneName) ??
            safeId("sc", sc.concurrentWith.sceneName),
          to: nodeId,
          label: "concurrent",
          style: "dashed",
        });
      } else if (i > 0) {
        edges.push({
          from: sceneNodeIds[i - 1]!,
          to: nodeId,
          label: "",
          style: sc.timeline === "main" ? "solid" : "dashed",
        });
      }
      lastSceneNodeIdByName.set(sc.name, nodeId);
    }
    graphs.push({ kind: "timeline", title: "Scene Timeline", nodes, edges });
  }

  // 2. Locations
  if (kind === "all" || kind === "locations") {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    for (const loc of checked.locations) {
      const eph = checked.ephemeralLocations.has(loc);
      nodes.push({
        id: safeId("loc", loc),
        label: eph ? `${loc} (ephemeral)` : loc,
        group: eph ? "ephemeral" : "location",
      });
    }
    for (const [from, adjs] of Object.entries(checked.locationAdjacency)) {
      for (const to of adjs) {
        const travelMins = getOwn(getOwn(checked.locationTravel, from) ?? {}, to);
        edges.push({
          from: safeId("loc", from),
          to: safeId("loc", to),
          label: travelMins !== undefined ? `adj ${travelMins}m` : "adjacent",
          style: "solid",
        });
      }
    }
    for (const [from, mons] of Object.entries(checked.locationMonitors)) {
      for (const to of mons) {
        edges.push({
          from: safeId("loc", from),
          to: safeId("loc", to),
          label: "monitors",
          style: "dashed",
        });
      }
    }
    for (const [from, tMap] of Object.entries(checked.locationTravel)) {
      const adjSet = new Set(getOwn(checked.locationAdjacency, from) ?? []);
      for (const [to, mins] of Object.entries(tMap)) {
        if (!adjSet.has(to)) {
          edges.push({
            from: safeId("loc", from),
            to: safeId("loc", to),
            label: `${mins}m`,
            style: "solid",
          });
        }
      }
    }
    graphs.push({ kind: "locations", title: "Location & Travel Graph", nodes, edges });
  }

  // 3. Knowledge & 2nd-order beliefs
  if (kind === "all" || kind === "knowledge") {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const addedNodes = new Set<string>();
    const addNode = (n: GraphNode) => {
      if (!addedNodes.has(n.id)) {
        addedNodes.add(n.id);
        nodes.push(n);
      }
    };
    for (const [charId, cSnap] of Object.entries(lastSnap.characters)) {
      addNode({ id: safeId("ch", charId), label: charId, group: "character" });
      for (const [factId, state] of Object.entries(cSnap.knowledge)) {
        if (state === "Unaware") continue;
        addNode({ id: safeId("fact", factId), label: factId, group: "fact" });
        edges.push({
          from: safeId("ch", charId),
          to: safeId("fact", factId),
          label: state,
          style: state === "Knows" || state === "KnowsFalse" ? "solid" : "dashed",
        });
      }
      if (cSnap.beliefs) {
        for (const [targetId, fMap] of Object.entries(cSnap.beliefs)) {
          for (const [factId, state] of Object.entries(fMap)) {
            if (state === "Unaware") continue;
            addNode({ id: safeId("ch", targetId), label: targetId, group: "character" });
            edges.push({
              from: safeId("ch", charId),
              to: safeId("ch", targetId),
              label: `thinks(${factId}: ${state})`,
              style: "dashed",
            });
          }
        }
      }
    }
    graphs.push({ kind: "knowledge", title: "Epistemic & Belief Graph", nodes, edges });
  }

  // 4. Setups & Payoffs
  if (kind === "all" || kind === "setups") {
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const addedSceneNodes = new Set<string>();
    const addSceneNode = (id: string, label: string) => {
      if (!addedSceneNodes.has(id)) {
        addedSceneNodes.add(id);
        nodes.push({ id, label, group: "scene" });
      }
    };
    const openIds = new Set((compileResult.finalState?.openSetups ?? []).map((s) => s.id));
    for (let i = 0; i < checked.scenes.length; i++) {
      const sc = checked.scenes[i]!;
      const scNodeId = safeId(`sc_s_${String(i).padStart(2, "0")}`, sc.name);
      for (const stmt of sc.statements) {
        if (stmt.kind === "SetupStmt") {
          const isOpen = openIds.has(stmt.id.name);
          addSceneNode(scNodeId, sc.name);
          nodes.push({
            id: safeId("setup", stmt.id.name),
            label: `${stmt.id.name} (${isOpen ? "OPEN" : "PAID OFF"})`,
            group: isOpen ? "open" : "resolved",
          });
          edges.push({
            from: scNodeId,
            to: safeId("setup", stmt.id.name),
            label: "setup",
            style: "solid",
          });
        } else if (stmt.kind === "PayoffStmt") {
          addSceneNode(scNodeId, sc.name);
          edges.push({
            from: safeId("setup", stmt.id.name),
            to: scNodeId,
            label: "payoff",
            style: "solid",
          });
        }
      }
    }
    graphs.push({ kind: "setups", title: "Setup & Payoff Graph", nodes, edges });
  }

  return { schemaVersion: "kanon.graph.v1", file: compileResult.file, graphs };
}

function renderMermaidSubgraph(g: StorySubgraph): string {
  const lines = [`flowchart LR`];
  for (const n of g.nodes) {
    lines.push(`  ${n.id}["${escapeMermaid(n.label)}"]`);
  }
  for (const e of g.edges) {
    const arrow = e.style === "dashed" ? "-.->" : "-->";
    const lbl = e.label ? `|"${escapeMermaid(e.label)}"|` : "";
    lines.push(`  ${e.from} ${arrow}${lbl} ${e.to}`);
  }
  return lines.join("\n");
}

function renderDot(data: StoryGraphData): string {
  const lines = [`digraph KanonStory {`, `  rankdir=LR;`];
  for (const g of data.graphs) {
    lines.push(`  subgraph cluster_${g.kind} {`);
    lines.push(`    label="${escapeDot(g.title)}";`);
    for (const n of g.nodes) {
      lines.push(`    ${n.id} [label="${escapeDot(n.label)}"];`);
    }
    for (const e of g.edges) {
      const attrs: string[] = [];
      if (e.label) attrs.push(`label="${escapeDot(e.label)}"`);
      if (e.style === "dashed") attrs.push(`style=dashed`);
      lines.push(`    ${e.from} -> ${e.to}${attrs.length > 0 ? ` [${attrs.join(", ")}]` : ""};`);
    }
    lines.push(`  }`);
  }
  lines.push(`}`);
  return `${lines.join("\n")}\n`;
}

export function exportStoryGraph(
  compileResult: CompileResult,
  options?: { kind?: StoryGraphKind; format?: StoryGraphFormat },
): string {
  const kind = options?.kind ?? "all";
  const format = options?.format ?? "mermaid";
  const data = buildStoryGraph(compileResult, kind);

  if (format === "json") {
    return `${canonicalStringify(data, 2)}\n`;
  }
  if (format === "dot") {
    return renderDot(data);
  }
  if (data.graphs.length === 1) {
    return `${renderMermaidSubgraph(data.graphs[0]!)}\n`;
  }
  const sections: string[] = [`# Kanon Story Graphs — ${compileResult.file}`, ""];
  for (const g of data.graphs) {
    sections.push(`## ${g.title}`, "", "```mermaid", renderMermaidSubgraph(g), "```", "");
  }
  return `${sections.join("\n").trimEnd()}\n`;
}
