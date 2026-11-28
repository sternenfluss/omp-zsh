import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  discoverSessionFamily,
  normalizeParentSessionId,
  readSessionHeader,
  readSessionSummary,
} from "../src/session.ts";
import {
  buildUnifiedTreeModel,
  formatGraphFzfLines,
  formatGraphPreview,
  formatGraphRow,
  formatTreePrompt,
  nextTreeViewMode,
  overlayRpcTree,
  parseSessionFileTree,
  renderUnifiedTreeRows,
  type TreePickerState,
} from "../src/tree-graph.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(file: string, lines: Array<Record<string, unknown>>): void {
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

function userMsg(id: string, parentId: string | null, text: string, ts: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function asstMsg(id: string, parentId: string | null, text: string, ts: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId,
    timestamp: ts,
    message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", content: [{ type: "text", text }] },
  };
}

function buildMultiSessionFixture() {
  const agentDir = makeTempDir("omp-zsh-tree-family-");
  const projDir = join(agentDir, "sessions", "--home-user-app--");
  mkdirSync(projDir, { recursive: true });

  const rootId = "1111aaaa-0000-4000-8000-000000000001";
  const rewindId = "01a2bbbb-0000-4000-8000-000000000002";
  const forkId = "9f3ccccc-0000-4000-8000-000000000003";
  const grandEmptyId = "7777dddd-0000-4000-8000-000000000004";
  const unrelatedId = "9999eeee-0000-4000-8000-000000000005";

  const rootFile = join(projDir, `2026-11-29T01-00-00-000Z_${rootId}.jsonl`);
  const rewindFile = join(projDir, `2026-11-29T02-00-00-000Z_${rewindId}.jsonl`);
  const forkFile = join(projDir, `2026-11-29T03-00-00-000Z_${forkId}.jsonl`);
  const grandEmptyFile = join(projDir, `2026-11-29T04-00-00-000Z_${grandEmptyId}.jsonl`);
  const unrelatedFile = join(projDir, `2026-11-29T05-00-00-000Z_${unrelatedId}.jsonl`);

  // Root session: 2 linear turns before #ckpt branch point a2, then continues u3..a4 + an in-session branch u3alt
  writeJsonl(rootFile, [
    { type: "session", version: 3, id: rootId, cwd: "/home/user/app", timestamp: "2026-11-29T01:00:00.000Z" },
    { type: "title", title: "Auth module design" },
    userMsg("u1", null, "init auth module", "2026-11-29T01:01:00.000Z"),
    asstMsg("a1", "u1", "scaffolded auth.ts", "2026-11-29T01:02:00.000Z"),
    userMsg("u2", "a1", "design schema", "2026-11-29T01:03:00.000Z"),
    asstMsg("a2", "u2", "schema design reply", "2026-11-29T01:04:00.000Z"),
    { type: "label", id: "lbl1", parentId: "a2", targetId: "a2", label: "ckpt" },
    userMsg("u3", "a2", "add sqlite migration", "2026-11-29T01:05:00.000Z"),
    asstMsg("a3", "u3", "sqlite migration reply", "2026-11-29T01:06:00.000Z"),
    userMsg("u4", "a3", "final sqlite cleanup", "2026-11-29T01:07:00.000Z"),
    asstMsg("a4", "u4", "sqlite cleanup done", "2026-11-29T01:08:00.000Z"),
    // In-session branch off a3
    userMsg("u4alt", "a3", "in-session sqlite alt", "2026-11-29T01:09:00.000Z"),
    { type: "custom", customType: "session_exit", id: "exit_root", parentId: "a4" },
  ]);

  // Rewind child (parentSession = full .jsonl path): copied u1..a2, then 2 new turns u3r..a4r
  writeJsonl(rewindFile, [
    {
      type: "session",
      version: 3,
      id: rewindId,
      cwd: "/home/user/app",
      timestamp: "2026-11-29T02:00:00.000Z",
      parentSession: rootFile,
    },
    { type: "title", title: "Postgres path" },
    userMsg("u1", null, "init auth module", "2026-11-29T01:01:00.000Z"),
    asstMsg("a1", "u1", "scaffolded auth.ts", "2026-11-29T01:02:00.000Z"),
    userMsg("u2", "a1", "design schema", "2026-11-29T01:03:00.000Z"),
    asstMsg("a2", "u2", "schema design reply", "2026-11-29T01:04:00.000Z"),
    userMsg("u3r", "a2", "try postgres", "2026-11-29T02:01:00.000Z"),
    asstMsg("a3r", "u3r", "postgres schema ready", "2026-11-29T02:02:00.000Z"),
    userMsg("u4r", "a3r", "add connection pooling", "2026-11-29T02:03:00.000Z"),
    asstMsg("a4r", "u4r", "configured pg.Pool max=10", "2026-11-29T02:04:00.000Z"),
    { type: "custom", customType: "session_exit", id: "exit_rewind", parentId: "a4r" },
  ]);

  // Fork child (parentSession = bare UUID): copied u1..a3, then 1 new turn u4f
  writeJsonl(forkFile, [
    {
      type: "session",
      version: 3,
      id: forkId,
      cwd: "/home/user/app",
      timestamp: "2026-11-29T03:00:00.000Z",
      parentSession: rootId,
    },
    { type: "title", title: "Test harness fork" },
    userMsg("u1", null, "init auth module", "2026-11-29T01:01:00.000Z"),
    asstMsg("a1", "u1", "scaffolded auth.ts", "2026-11-29T01:02:00.000Z"),
    userMsg("u2", "a1", "design schema", "2026-11-29T01:03:00.000Z"),
    asstMsg("a2", "u2", "schema design reply", "2026-11-29T01:04:00.000Z"),
    userMsg("u3", "a2", "add sqlite migration", "2026-11-29T01:05:00.000Z"),
    asstMsg("a3", "u3", "sqlite migration reply", "2026-11-29T01:06:00.000Z"),
    userMsg("u4f", "a3", "refactor test harness", "2026-11-29T03:01:00.000Z"),
  ]);

  // Grandchild freshly rewound from rewindChild at a3r with 0 unique turns yet
  writeJsonl(grandEmptyFile, [
    {
      type: "session",
      version: 3,
      id: grandEmptyId,
      cwd: "/home/user/app",
      timestamp: "2026-11-29T04:00:00.000Z",
      parentSession: rewindFile,
    },
    userMsg("u1", null, "init auth module", "2026-11-29T01:01:00.000Z"),
    asstMsg("a1", "u1", "scaffolded auth.ts", "2026-11-29T01:02:00.000Z"),
    userMsg("u2", "a1", "design schema", "2026-11-29T01:03:00.000Z"),
    asstMsg("a2", "u2", "schema design reply", "2026-11-29T01:04:00.000Z"),
    userMsg("u3r", "a2", "try postgres", "2026-11-29T02:01:00.000Z"),
    asstMsg("a3r", "u3r", "postgres schema ready", "2026-11-29T02:02:00.000Z"),
  ]);

  // Unrelated session that must NOT appear in the family
  writeJsonl(unrelatedFile, [
    { type: "session", version: 3, id: unrelatedId, cwd: "/home/user/app", timestamp: "2026-11-29T05:00:00.000Z" },
    userMsg("x1", null, "completely separate task", "2026-11-29T05:01:00.000Z"),
  ]);

  return {
    agentDir,
    rootId,
    rewindId,
    forkId,
    grandEmptyId,
    unrelatedId,
    rootFile,
    rewindFile,
    forkFile,
    grandEmptyFile,
    unrelatedFile,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Unified git-graph :tree and session family lineage", () => {
  test("normalizeParentSessionId handles bare fork UUIDs and full .jsonl rewind paths", () => {
    expect(normalizeParentSessionId("1111aaaa-0000-4000-8000-000000000001")).toEqual({
      id: "1111aaaa-0000-4000-8000-000000000001",
      kind: "fork",
    });
    expect(
      normalizeParentSessionId(
        "/home/ukyo/.omp/agent/sessions/--app--/2026-11-29T01-00-00-000Z_1111aaaa-0000.jsonl",
      ),
    ).toEqual({
      id: "1111aaaa-0000",
      kind: "rewind",
    });
    expect(normalizeParentSessionId("C:\\sessions\\2026_abcd1234.jsonl")).toEqual({
      id: "abcd1234",
      kind: "rewind",
    });
    expect(normalizeParentSessionId("")).toBeNull();
    expect(normalizeParentSessionId(null)).toBeNull();
  });

  test("readSessionHeader, readSessionSummary, and discoverSessionFamily link full lineage and exclude unrelated sessions", () => {
    const fx = buildMultiSessionFixture();

    const rwHdr = readSessionHeader(fx.rewindFile);
    expect(rwHdr?.id).toBe(fx.rewindId);
    expect(rwHdr?.parentSessionId).toBe(fx.rootId);
    expect(rwHdr?.parentSessionKind).toBe("rewind");

    const fkSummary = readSessionSummary(fx.forkFile);
    expect(fkSummary?.parentSessionId).toBe(fx.rootId);
    expect(fkSummary?.parentSessionKind).toBe("fork");

    // Discovering from root, middle child, or leaf grandchild yields the exact same 4-session family
    for (const seed of [fx.rootId, fx.rewindId, fx.grandEmptyId]) {
      const fam = discoverSessionFamily(seed, { agentDir: fx.agentDir });
      expect(fam.map((s) => s.id)).toEqual([fx.rootId, fx.rewindId, fx.forkId, fx.grandEmptyId]);
      expect(fam.some((s) => s.id === fx.unrelatedId)).toBe(false);
    }
  });

  test("buildUnifiedTreeModel deduplicates shared prefixes, pinpoints divergence turns, and attaches empty fork tips", () => {
    const fx = buildMultiSessionFixture();
    const fam = discoverSessionFamily(fx.rewindId, { agentDir: fx.agentDir });
    const parsed = fam.map((h) => parseSessionFileTree(h.file, h)!);
    const model = buildUnifiedTreeModel(parsed, fx.rewindId);

    expect(model.sessionOrder).toEqual([fx.rootId, fx.rewindId, fx.forkId, fx.grandEmptyId]);
    // Shared prefix u1..a2 lives on root canonical keys and lists all sharing sessions
    const a2Key = `${fx.rootId}:a2`;
    expect(model.nodesByKey[a2Key]?.label).toBe("ckpt");
    expect(model.nodesByKey[a2Key]?.memberSessionIds).toContain(fx.rootId);
    expect(model.nodesByKey[a2Key]?.memberSessionIds).toContain(fx.rewindId);
    expect(model.nodesByKey[a2Key]?.memberSessionIds).toContain(fx.forkId);
    expect(model.nodesByKey[a2Key]?.memberSessionIds).toContain(fx.grandEmptyId);

    // Rewind child diverges right at a2
    const u3rKey = `${fx.rewindId}:u3r`;
    expect(model.nodesByKey[u3rKey]?.parentKey).toBe(a2Key);
    expect(model.nodesByKey[u3rKey]?.forkMeta).toEqual({
      fromSessionId: fx.rootId,
      toSessionId: fx.rewindId,
      kind: "rewind",
      branchPointEntryId: "a2",
    });

    // Fork child diverges right at a3 (which also has in-session branch u4alt and trunk u4!)
    const a3Key = `${fx.rootId}:a3`;
    expect(model.nodesByKey[a3Key]?.childKeys).toContain(`${fx.rootId}:u4`);
    expect(model.nodesByKey[a3Key]?.childKeys).toContain(`${fx.rootId}:u4alt`);
    expect(model.nodesByKey[a3Key]?.childKeys).toContain(`${fx.forkId}:u4f`);
    expect(model.nodesByKey[`${fx.forkId}:u4f`]?.forkMeta).toEqual({
      fromSessionId: fx.rootId,
      toSessionId: fx.forkId,
      kind: "fork",
      branchPointEntryId: "a3",
    });

    // Freshly rewound grandchild with 0 unique turns gets a synthetic tip under rewindChild:a3r
    const grandTipKey = `${fx.grandEmptyId}:__tip__`;
    const grandTip = model.nodesByKey[grandTipKey];
    expect(grandTip?.isSyntheticTip).toBe(true);
    expect(grandTip?.parentKey).toBe(`${fx.rewindId}:a3r`);
    expect(grandTip?.forkMeta?.branchPointEntryId).toBe("a3r");

    // Active HEAD resolves past session_exit to rewindChild:a4r
    expect(model.activeHeadKey).toBe(`${fx.rewindId}:a4r`);
  });

  test("renderUnifiedTreeRows renders crossing-free rails, collapses linear runs, expands on demand, and switches modes cleanly", () => {
    const fx = buildMultiSessionFixture();
    const fam = discoverSessionFamily(fx.rewindId, { agentDir: fx.agentDir });
    const parsed = fam.map((h) => parseSessionFileTree(h.file, h)!);
    const model = buildUnifiedTreeModel(parsed, fx.rewindId);

    // 1. Family Compact mode: u1 -> a1 -> u2 collapses into a single run before #ckpt branch point a2
    const compactRows = renderUnifiedTreeRows(model, { mode: "family-compact" });
    const runRows = compactRows.filter((r) => r.kind === "run");
    expect(runRows.length).toBeGreaterThanOrEqual(1);
    const rootRun = runRows[0]!;
    expect(rootRun.turnCount).toBe(2);
    expect(rootRun.entryCount).toBe(3); // u1, a1, u2
    expect(rootRun.graphPlain).toContain("┆");

    // Branch point a2 shows ◇─╮ connector; a3 has 3 children (u4, u4alt, u4f) so shows ◇─┬─╮!
    const a2Row = compactRows.find((r) => r.key === `${fx.rootId}:a2`)!;
    expect(a2Row.isBranchPoint).toBe(true);
    expect(a2Row.graphPlain).toBe("◇─╮");

    const a3Row = compactRows.find((r) => r.key === `${fx.rootId}:a3`)!;
    expect(a3Row.isBranchPoint).toBe(true);
    expect(a3Row.graphPlain).toBe("◇─┬─╮");

    // Active HEAD a4r has ● glyph on lane 1 (with trunk │ on lane 0)
    const headRow = compactRows.find((r) => r.isActive)!;
    expect(headRow.key).toBe(`${fx.rewindId}:a4r`);
    expect(headRow.graphPlain).toBe("│ ●");

    // Grandchild synthetic tip sits on lane 2 while lanes 0 and 1 continue vertically
    const grandRow = compactRows.find((r) => r.key === `${fx.grandEmptyId}:__tip__`)!;
    expect(grandRow.graphPlain).toBe("│ │ ○");

    // Expanding rootRun reveals u1, a1, u2 tagged with sourceRunId
    const expandedRunRows = renderUnifiedTreeRows(model, {
      mode: "family-compact",
      expandedRuns: [rootRun.key],
    });
    expect(expandedRunRows.some((r) => r.key === `${fx.rootId}:u1` && r.sourceRunId === rootRun.key)).toBe(true);
    expect(expandedRunRows.some((r) => r.key === `${fx.rootId}:a1` && r.sourceRunId === rootRun.key)).toBe(true);

    // 2. Family Expanded mode: zero collapsed runs, includes all 4 sessions
    const expandedRows = renderUnifiedTreeRows(model, { mode: "family-expanded" });
    expect(expandedRows.filter((r) => r.kind === "run")).toHaveLength(0);
    expect(new Set(expandedRows.map((r) => r.sessionId)).size).toBe(4);

    // 3. Current Session Full mode: only entries in rewindId (u1..a2 shared + u3r..a4r unique)
    const currentRows = renderUnifiedTreeRows(model, { mode: "current-full" });
    expect(currentRows.every((r) => r.inCurrentSession)).toBe(true);
    expect(currentRows.map((r) => r.entryId)).toEqual(["u1", "a1", "u2", "a2", "u3r", "a3r", "u4r", "a4r"]);
    expect(currentRows.some((r) => r.entryId === "u4f")).toBe(false);

    // Formatting & previews
    const maxW = compactRows.reduce((m, r) => Math.max(m, r.graphWidth), 2);
    const runLine = formatGraphRow(rootRun, maxW, { useColor: false, multiSession: true });
    expect(runLine).toContain("1111");
    expect(runLine).toContain("2 turns");
    expect(runLine).toContain("init auth module");

    const runPreview = formatGraphPreview(rootRun, model, false);
    expect(runPreview).toContain("COLLAPSED RUN");
    expect(runPreview).toContain("init auth module");
    expect(runPreview).toContain("design schema");

    const a2Preview = formatGraphPreview(a2Row, model, false);
    expect(a2Preview).toContain("#ckpt");
    expect(a2Preview).toContain("Branches from here:");
    expect(a2Preview).toContain("[rewind]");

    const forkRow = compactRows.find((r) => r.key === `${fx.forkId}:u4f`)!;
    const forkPreview = formatGraphPreview(forkRow, model, false);
    expect(forkPreview).toContain("Forked from 1111aaaa @ a3");
    expect(forkPreview).toContain("Enter: attach session 9f3ccccc");
  });

  test("mode cycling and rpc-cmd.ts fast local fzf helper subcommands work end-to-end", () => {
    // Multi-session cycles all 3 modes; single-session toggles between compact and full
    expect(nextTreeViewMode("family-compact", 3)).toBe("family-expanded");
    expect(nextTreeViewMode("family-expanded", 3)).toBe("current-full");
    expect(nextTreeViewMode("current-full", 3)).toBe("family-compact");
    expect(nextTreeViewMode("family-compact", 1)).toBe("current-full");
    expect(nextTreeViewMode("current-full", 1)).toBe("family-compact");
    expect(formatTreePrompt("family-compact", 3)).toBe("tree [Family · Compact]> ");
    expect(formatTreePrompt("family-compact", 1)).toBe("tree [Compact]> ");

    // Exercise rpc-cmd.ts tree-cycle-mode, tree-prompt, tree-render, tree-toggle-run, tree-preview
    const fx = buildMultiSessionFixture();
    const fam = discoverSessionFamily(fx.rewindId, { agentDir: fx.agentDir });
    const parsed = fam.map((h) => parseSessionFileTree(h.file, h)!);
    const model = buildUnifiedTreeModel(parsed, fx.rewindId);
    const initialRows = renderUnifiedTreeRows(model, { mode: "family-compact" });
    const stateFile = join(makeTempDir("omp-zsh-tree-state-"), "state.json");
    const initState: TreePickerState = {
      mode: "family-compact",
      expandedRuns: [],
      model,
      rows: initialRows,
    };
    writeFileSync(stateFile, JSON.stringify(initState), "utf8");

    const rpcScript = resolve(import.meta.dir, "../src/rpc-cmd.ts");
    const runSub = (...args: string[]) =>
      Bun.spawnSync(["bun", rpcScript, ...args], { stdout: "pipe", stderr: "pipe" });

    // Preview collapsed run
    const runKey = initialRows.find((r) => r.kind === "run")!.key;
    const prevRes = runSub("tree-preview", stateFile, runKey);
    expect(prevRes.exitCode).toBe(0);
    expect(prevRes.stdout.toString()).toContain("COLLAPSED RUN");

    // Toggle run expanded via tree-toggle-run + tree-render
    expect(runSub("tree-toggle-run", stateFile, runKey).exitCode).toBe(0);
    const renderExpanded = runSub("tree-render", stateFile);
    expect(renderExpanded.exitCode).toBe(0);
    expect(renderExpanded.stdout.toString()).toContain("init auth module");
    expect(renderExpanded.stdout.toString()).toContain("scaffolded auth.ts");

    // Cycle mode via tree-cycle-mode + tree-prompt
    expect(runSub("tree-cycle-mode", stateFile).exitCode).toBe(0);
    const promptRes = runSub("tree-prompt", stateFile);
    expect(promptRes.exitCode).toBe(0);
    expect(promptRes.stdout.toString()).toBe("tree [Family · Expanded]> ");

    const updated = JSON.parse(readFileSync(stateFile, "utf8")) as TreePickerState;
    expect(updated.mode).toBe("family-expanded");
    expect(formatGraphFzfLines(updated.rows, true, false).length).toBeGreaterThan(0);
  });

  test("overlayRpcTree overrides live leafId and labels while preserving JSONL lineage metadata", () => {
    const fx = buildMultiSessionFixture();
    const base = parseSessionFileTree(fx.rewindFile)!;
    const overlaid = overlayRpcTree(base, fx.rewindId, {
      leafId: "u3r",
      tree: [
        {
          entry: userMsg("u1", null, "init auth module", "2026-11-29T01:01:00.000Z"),
          label: "live-root",
          children: [
            {
              entry: userMsg("u3r", "u1", "try postgres", "2026-11-29T02:01:00.000Z"),
              children: [],
            },
          ],
        },
      ],
    });
    expect(overlaid.leafId).toBe("u3r");
    expect(overlaid.labels["u1"]).toBe("live-root");
    expect(overlaid.parentSessionId).toBe(fx.rootId);
    expect(overlaid.parentSessionKind).toBe("rewind");
  });
});
