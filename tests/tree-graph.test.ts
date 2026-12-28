import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatFzfHeader, getFzfPaneWidth, getFzfPreviewWindow } from "../src/fzf.ts";
import { parseCrossSessionNonTipChoice, parseYesNoConfirm } from "../src/rpc-cmd.ts";
import {
  discoverSessionFamily,
  normalizeParentSessionId,
  readSessionHeader,
  readSessionSummary,
} from "../src/session.ts";
import {
  buildConversationLog,
  buildUnifiedTreeModel,
  filterConversationLogEntries,
  formatConversationLogFzfLines,
  formatConversationLogPreview,
  formatGraphFzfLines,
  formatGraphPreview,
  formatGraphRow,
  formatTreeHeader,
  formatTreePrompt,
  nextTreeViewMode,
  overlayRpcTree,
  parseSessionFileTree,
  renderUnifiedTreeRows,
  type ConversationLogPickerState,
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

    // Branch point a2 shows ◆─╮ connector; a3 has 3 children (u4 primary + u4alt, u4f secondaries on lane 1 via ├─)
    const a2Row = compactRows.find((r) => r.key === `${fx.rootId}:a2`)!;
    expect(a2Row.isBranchPoint).toBe(true);
    expect(a2Row.graphPlain).toBe("◆─╮");

    const a3Row = compactRows.find((r) => r.key === `${fx.rootId}:a3`)!;
    expect(a3Row.isBranchPoint).toBe(true);
    expect(a3Row.graphPlain).toBe("◆─╮");
    const u4altRow = compactRows.find((r) => r.key === `${fx.rootId}:u4alt`)!;
    const u4fRow = compactRows.find((r) => r.key === `${fx.forkId}:u4f`)!;
    expect(u4altRow.graphPlain).toBe("│ *");
    expect(u4fRow.graphPlain).toBe("├─*");
    const headRow = compactRows.find((r) => r.isActive)!;
    expect(headRow.key).toBe(`${fx.rewindId}:a4r`);
    expect(headRow.graphPlain).toBe("│ ●");

    // Grandchild synthetic tip uses high-visibility * on lane 2 while lanes 0 and 1 continue vertically
    const grandRow = compactRows.find((r) => r.key === `${fx.grandEmptyId}:__tip__`)!;
    expect(grandRow.graphPlain).toBe("│ │ *");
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

  test("rewinding to the beginning leaves old turns visible but off the active path", () => {
    const fx = buildMultiSessionFixture();
    const base = parseSessionFileTree(fx.rootFile)!;
    const previousTurn = userMsg("old", null, "abandoned prompt", "2026-11-29T01:00:00.000Z");
    const exit = { type: "custom", customType: "session_exit", id: "exit", parentId: null };
    const tree = [{ entry: previousTurn, children: [] }, { entry: exit, children: [] }];
    for (const leafId of [null, "exit"]) {
      const session = overlayRpcTree(base, fx.rootId, { leafId, tree });
      expect(session.leafId).toBe(leafId);
      const model = buildUnifiedTreeModel([session], fx.rootId);
      const rows = renderUnifiedTreeRows(model, { mode: "family-expanded" });
      expect(rows.map((row) => [row.summary, row.isActive, row.onActivePath])).toEqual([
        ["abandoned prompt", false, false],
      ]);
      expect(buildConversationLog(model)).toEqual([]);
    }
  });

  test("rewinding before the copied prefix keeps an empty fork off the source path", () => {
    const fx = buildMultiSessionFixture();
    const parent = parseSessionFileTree(fx.rootFile)!;
    const child = { ...parent, id: fx.forkId, shortId: fx.forkId.slice(0, 8),
      parentSessionId: fx.rootId, parentSessionKind: "fork" as const, leafId: null };
    const model = buildUnifiedTreeModel([parent, child], child.id);
    const tip = model.nodesByKey[model.activeHeadKey!];
    expect(tip?.parentKey).toBeNull();
    expect(tip?.summary).toBe("(empty fork from start)");
  });

  test("nested rewind uses branchOf even when its immediate source has been deleted", () => {
    const fx = buildMultiSessionFixture();
    const dir = makeTempDir("omp-zsh-tree-branch-origin-");
    const id = "cccc1111-0000-4000-8000-000000000001";
    const file = join(dir, `${id}.jsonl`);
    writeJsonl(file, [{
      type: "session",
      id,
      parentSession: `${dir}/deleted.jsonl`,
      forkTrigger: "rewind",
      branchOf: fx.rootId,
      forkedAt: null,
    }]);
    const family = discoverSessionFamily(id, { activeSessionFile: file, agentDir: fx.agentDir });
    const model = buildUnifiedTreeModel(family.map((hdr) => parseSessionFileTree(hdr.file, hdr)!), id);
    const tip = model.nodesByKey[model.activeHeadKey!];
    expect(tip?.forkMeta?.fromSessionId).toBe(fx.rootId);
    expect(tip?.parentKey).toBeNull();
  });

  test("line-1 title + line-2 session header (omp v19 format) and deleted middle session (aa -> deleted bb -> cc) stitch cleanly", () => {
    const agentDir = makeTempDir("omp-zsh-tree-deleted-mid-");
    const projDir = join(agentDir, "sessions", "--workspace--");
    mkdirSync(projDir, { recursive: true });

    const aaId = "aaaa1111-0000-4000-8000-000000000001";
    const deletedBbId = "bbbb2222-0000-4000-8000-000000000002";
    const ccId = "cccc3333-0000-4000-8000-000000000003";
    const ddId = "dddd4444-0000-4000-8000-000000000004";

    const aaFile = join(projDir, `2026-11-29T01-00-00-000Z_${aaId}.jsonl`);
    const ccFile = join(projDir, `2026-11-29T03-00-00-000Z_${ccId}.jsonl`);
    const ddFile = join(projDir, `2026-11-29T04-00-00-000Z_${ddId}.jsonl`);

    // Real omp v19 format: line 1 is {"type":"title",...}, line 2 is {"type":"session",...}
    writeJsonl(aaFile, [
      { type: "title", title: "Root Session AA" },
      { type: "session", version: 3, id: aaId, cwd: "/workspace", timestamp: "2026-11-29T01:00:00.000Z" },
      userMsg("e1", null, "root prompt", "2026-11-29T01:01:00.000Z"),
      asstMsg("e2", "e1", "root reply", "2026-11-29T01:02:00.000Z"),
      userMsg("e3a", "e2", "continue on AA", "2026-11-29T01:03:00.000Z"),
    ]);

    // cc forked from deletedBbId (NOT on disk), retaining copied prefix e1 -> e2
    writeJsonl(ccFile, [
      { type: "title", title: "Grandchild CC" },
      {
        type: "session",
        version: 3,
        id: ccId,
        cwd: "/workspace",
        timestamp: "2026-11-29T03:00:00.000Z",
        parentSession: deletedBbId,
        providerPromptCacheKey: deletedBbId,
      },
      userMsg("e1", null, "root prompt", "2026-11-29T01:01:00.000Z"),
      asstMsg("e2", "e1", "root reply", "2026-11-29T01:02:00.000Z"),
      userMsg("e3c", "e2", "diverged in CC after BB deleted", "2026-11-29T03:01:00.000Z"),
    ]);

    // dd rewound directly from cc via absolute path (line 2 session header)
    writeJsonl(ddFile, [
      { type: "title", title: "Great-grandchild DD" },
      {
        type: "session",
        version: 3,
        id: ddId,
        cwd: "/workspace",
        timestamp: "2026-11-29T04:00:00.000Z",
        parentSession: ccFile,
      },
      userMsg("e1", null, "root prompt", "2026-11-29T01:01:00.000Z"),
      asstMsg("e2", "e1", "root reply", "2026-11-29T01:02:00.000Z"),
      userMsg("e3c", "e2", "diverged in CC after BB deleted", "2026-11-29T03:01:00.000Z"),
      userMsg("e4d", "e3c", "branch DD", "2026-11-29T04:01:00.000Z"),
    ]);

    const hdrCc = readSessionHeader(ccFile);
    expect(hdrCc?.id).toBe(ccId);
    expect(hdrCc?.parentSessionId).toBe(deletedBbId);
    expect(hdrCc?.firstMessageId).toBe("e1");

    // Discovering from AA, CC, or DD reunites all 3 despite BB being deleted
    for (const seed of [aaId, ccId, ddId]) {
      const fam = discoverSessionFamily(seed, { agentDir });
      expect(fam.map((s) => s.id)).toEqual([aaId, ccId, ddId]);
    }

    const fam = discoverSessionFamily(ccId, { agentDir });
    const parsed = fam.map((h) => parseSessionFileTree(h.file, h)!);
    const model = buildUnifiedTreeModel(parsed, ccId);

    // CC stitched cleanly onto AA at e2 with viaMissingParentId recorded
    const e3cNode = model.nodesByKey[`${ccId}:e3c`];
    expect(e3cNode?.parentKey).toBe(`${aaId}:e2`);
    expect(e3cNode?.forkMeta).toEqual({
      fromSessionId: aaId,
      toSessionId: ccId,
      kind: "fork",
      branchPointEntryId: "e2",
      viaMissingParentId: deletedBbId,
    });

    const rows = renderUnifiedTreeRows(model, { mode: "family-compact" });
    const ccRow = rows.find((r) => r.key === `${ccId}:e3c`)!;
    expect(formatGraphRow(ccRow, 6, { useColor: false, multiSession: true })).toContain("[fork*]");
    expect(formatGraphPreview(ccRow, model, false)).toContain("via deleted bbbb2222");
  });

  test("deeply nested forks and wide branch hubs cap horizontal rail width gracefully", () => {
    const agentDir = makeTempDir("omp-zsh-tree-wide-");
    const projDir = join(agentDir, "sessions", "--wide--");
    mkdirSync(projDir, { recursive: true });

    const rootId = "0000root-0000-4000-8000-000000000000";
    const rootFile = join(projDir, `2026-11-29T00-00-00-000Z_${rootId}.jsonl`);
    // Root with 6 sibling branches off u1, plus nested depth-6 forks
    const entries: Array<Record<string, unknown>> = [
      { type: "title", title: "Wide hub" },
      { type: "session", version: 3, id: rootId, cwd: "/wide", timestamp: "2026-11-29T00:00:00.000Z" },
      userMsg("u1", null, "hub root", "2026-11-29T00:01:00.000Z"),
      userMsg("t0", "u1", "trunk continuation", "2026-11-29T00:02:00.000Z"),
    ];
    for (let i = 1; i <= 6; i++) {
      entries.push(userMsg(`b${i}`, "u1", `hub branch ${i}`, `2026-11-29T00:0${i + 2}:00.000Z`));
    }
    // Add nested chain of 6 forks off b6
    let parent = "b6";
    for (let d = 1; d <= 6; d++) {
      entries.push(userMsg(`d${d}a`, parent, `depth ${d} trunk`, `2026-11-29T01:0${d}:00.000Z`));
      entries.push(userMsg(`d${d}b`, parent, `depth ${d} side`, `2026-11-29T01:1${d}:00.000Z`));
      parent = `d${d}b`;
    }
    writeJsonl(rootFile, entries);

    const parsed = parseSessionFileTree(rootFile)!;
    const model = buildUnifiedTreeModel([parsed], rootId);
    const rows = renderUnifiedTreeRows(model, { mode: "family-expanded", maxLanes: 4 });

    // 6 sibling hub branches all reuse lane 1 via ├─ without consuming 6 lanes!
    const b1Row = rows.find((r) => r.entryId === "b1")!;
    const b2Row = rows.find((r) => r.entryId === "b2")!;
    const b5Row = rows.find((r) => r.entryId === "b5")!;
    expect(b1Row.lane).toBe(1);
    expect(b2Row.lane).toBe(1);
    expect(b5Row.lane).toBe(1);
    expect(b2Row.graphPlain).toBe("├─*");
    expect(b5Row.graphPlain).toBe("├─*");

    // Max rail width stays strictly bounded even with 6-way hub + depth-6 nested forks
    const maxWidth = Math.max(...rows.map((r) => r.graphWidth));
    expect(maxWidth).toBeLessThanOrEqual(9);
    const foldedRows = rows.filter((r) => r.graphPlain.includes("»"));
    expect(foldedRows.length).toBeGreaterThan(0);
    // Fixed outer columns 0..maxLanes-1 ALWAYS stay pinned in exact columns (│ │ │ │»*) with invariant colors!
    for (const row of foldedRows) {
      expect(row.graphPlain.startsWith("│ │ │ │»")).toBe(true);
      expect(row.graphAnsi.startsWith("\x1b[36m│\x1b[0m ")).toBe(true);
    }
    // Role styling: bold full user line, bright italic [asst], muted [compact] (zero chromatic lane collision)
    const coloredUserRow = formatGraphRow(b1Row, 9, { useColor: true, multiSession: false });
    expect(coloredUserRow).toContain("\x1b[1m[user]\x1b[0m \x1b[1mhub branch 1\x1b[0m");
    expect(coloredUserRow).not.toContain("\x1b[36m[user]");

    const asstSample = { ...b1Row, kind: "assistant" as const, roleLabel: "asst", summary: "reply text", isActive: false };
    expect(formatGraphRow(asstSample, 9, { useColor: true, multiSession: false })).toContain("\x1b[3m\x1b[97m[asst]\x1b[0m reply text");

    const compactSample = { ...b1Row, kind: "compact" as const, roleLabel: "compact", summary: "compacted", isActive: false };
    expect(formatGraphRow(compactSample, 9, { useColor: true, multiSession: false })).toContain("\x1b[2m\x1b[38;5;245m[compact]\x1b[0m \x1b[2m\x1b[38;5;245mcompacted\x1b[0m");
  });
  test("formatFzfHeader wraps key hints to narrow pane widths and formatTreePrompt shows +raw", () => {
    const hdr = formatTreeHeader(5, { showAll: true, maxWidth: 46, useColor: false });
    const lines = hdr.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines[0]).toContain("5 sessions");
    expect(lines[0]).toContain("+raw tools/meta");
    for (const hintLine of lines.slice(1)) {
      expect(hintLine.length).toBeLessThanOrEqual(46);
    }
    expect(hdr).toContain("^G mode");
    expect(hdr).toContain("^F rewind");
    expect(hdr).toContain("^B sum");
    expect(hdr).toContain("^L label");
    expect(hdr).toContain("^O tui");

    expect(formatTreePrompt("family-compact", 3, true)).toBe("tree [Family · Compact +raw]> ");
    expect(formatFzfHeader(null, [["Enter", "select"], ["^G", "mode"], ["^F", "rewind"], ["^O", "tui"]], { maxWidth: 30, useColor: false }).split("\n").length).toBeGreaterThan(1);
    expect(getFzfPreviewWindow(52, 85)).toBe("down:45%:wrap");
    expect(getFzfPreviewWindow(52, 120)).toBe("right:52%:wrap");
    expect(getFzfPaneWidth(52, 120)).toBeLessThan(60);
  });

  test("confirmation guard parsers handle cross-session non-tip actions and new-session y/N prompts", () => {
    expect(parseCrossSessionNonTipChoice("n", true)).toBe("navigate");
    expect(parseCrossSessionNonTipChoice("a", true)).toBe("attach-tip");
    expect(parseCrossSessionNonTipChoice("f", true)).toBe("fork");
    // Fork disallowed for non-user entries
    expect(parseCrossSessionNonTipChoice("f", false)).toBe("cancel");
    expect(parseCrossSessionNonTipChoice("", true)).toBe("cancel");
    expect(parseCrossSessionNonTipChoice(undefined, true)).toBe("cancel");

    expect(parseYesNoConfirm("y")).toBe(true);
    expect(parseYesNoConfirm("YES")).toBe(true);
    expect(parseYesNoConfirm("n")).toBe(false);
    expect(parseYesNoConfirm("")).toBe(false);
    expect(parseYesNoConfirm(undefined)).toBe(false);
  });

  test("respects activeLeafId off-branch markers and dynamic FZF_PREVIEW_COLUMNS width", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-activeleaf-"));
    const prevPreviewCols = process.env.FZF_PREVIEW_COLUMNS;
    try {
      const file = join(dir, "2026-12-05T12-00-00-000Z_eee55555-0000.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: "eee55555-0000", cwd: dir }),
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: "alpha prompt" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            message: { role: "assistant", content: [{ type: "text", text: Array.from({ length: 24 }, (_, i) => `token${i}`).join(" ") }] },
          }),
          JSON.stringify({
            type: "custom",
            customType: "model_usage",
            id: "mu1",
            parentId: "a1",
            activeLeafId: "u1",
            data: {},
          }),
        ].join("\n") + "\n",
      );
      const parsed = parseSessionFileTree(file);
      expect(parsed?.leafId).toBe("u1");

      // Wide FZF_PREVIEW_COLUMNS allows long lines without wrapping at 72
      process.env.FZF_PREVIEW_COLUMNS = "160";
      const model = buildUnifiedTreeModel([parsed!], "eee55555-0000");
      const rows = renderUnifiedTreeRows(model, { mode: "current-full", expandedRuns: [] });
      const a1Row = rows.find((r) => r.entryId === "a1")!;
      const widePreview = formatGraphPreview(a1Row, model, true).replace(/\x1b\[[0-9;]*m/g, "");
      expect(widePreview).toContain("token0 token1 token2");
      // Fits on fewer lines at width 160 than at width 40
      process.env.FZF_PREVIEW_COLUMNS = "40";
      const narrowPreview = formatGraphPreview(a1Row, model, true).replace(/\x1b\[[0-9;]*m/g, "");
      expect(narrowPreview.split("\n").length).toBeGreaterThan(widePreview.split("\n").length);
    } finally {
      if (prevPreviewCols === undefined) delete process.env.FZF_PREVIEW_COLUMNS;
      else process.env.FZF_PREVIEW_COLUMNS = prevPreviewCols;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("log-preview delivers the entire wrapped turn through a pipe, including its final line", async () => {
    const stateFile = join(makeTempDir("omp-zsh-long-log-"), "log-state.json");
    const body = "Row of prose with a long continuation that wraps in the preview panel.\n".repeat(6000) + "Final line 日本語";
    const entry = { key: "session:a1", entryId: "a1", roleLabel: "asst", index: 1, fullText: body };
    writeFileSync(stateFile, JSON.stringify({ entries: [entry] }));
    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/rpc-cmd.ts"), "log-preview", stateFile, entry.key], {
      env: { ...process.env, FZF_PREVIEW_COLUMNS: "40" }, stdout: "pipe", stderr: "inherit",
    });
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    let output = decoder.decode(first.value, { stream: true });
    // Pause between reads like a preview pane busy painting its first page.
    await Bun.sleep(40);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += decoder.decode(chunk.value, { stream: true });
    }
    output += decoder.decode();
    expect(await child.exited).toBe(0);
    expect(output.match(/Row of prose/g)).toHaveLength(6000);
    expect(output.trimEnd()).toEndWith("Final line 日本語");
  });

  test("buildConversationLog builds active-branch searchable log and rpc-cmd log helpers toggle state", () => {
    const fx = buildMultiSessionFixture();
    const fam = discoverSessionFamily(fx.rootId, { agentDir: fx.agentDir });
    const parsed = fam.map((h) => parseSessionFileTree(h.file, h)!);
    const compactModel = buildUnifiedTreeModel(parsed, fx.rootId, { showAll: false });
    const rawModel = buildUnifiedTreeModel(parsed, fx.rootId, { showAll: true });
    for (const model of [compactModel, rawModel]) {
      model.nodesByKey[`${fx.rootId}:a1`]!.fullText += "\nHidden_Needle_xyz --model -- user's detail";
    }

    const log = buildConversationLog(compactModel);
    expect(log.length).toBeGreaterThanOrEqual(4);
    // Excludes fork/rewind sibling sessions and only walks active branch chronologically
    expect(log.every((e) => e.sessionId === fx.rootId)).toBe(true);
    expect(log[0]!.index).toBe(1);
    expect(log[log.length - 1]!.isActive).toBe(true);

    const reversed = buildConversationLog(compactModel, { reverse: true });
    expect(reversed[0]!.index).toBe(log[log.length - 1]!.index);

    // Searchable lines keep 2 tab fields for fzf --with-nth=2 and filterConversationLogEntries searches full body
    const fzfLines = formatConversationLogFzfLines(log, false, 70);
    expect(fzfLines[0]!.split("\t")).toHaveLength(2);
    expect(filterConversationLogEntries(log, "scaffolded auth.ts")).toHaveLength(1);
    expect(filterConversationLogEntries(log, "nonexistent_token_xyz")).toHaveLength(0);
    const hiddenMatch = filterConversationLogEntries(log, "HIDDEN_NEEDLE_XYZ scaffolded");
    expect(hiddenMatch.map((entry) => entry.entryId)).toEqual(["a1"]);
    expect(hiddenMatch[0]!.summary).not.toContain("Hidden_Needle_xyz");
    expect(filterConversationLogEntries(log, "  \t ")).toBe(log);
    expect(filterConversationLogEntries(log, "#2 a1").map((entry) => entry.entryId)).toEqual(["a1"]);

    // formatTreeHeader advertises ^T log integration (avoiding Ctrl-V paste collision)
    expect(formatTreeHeader(2, { useColor: false })).toContain("^T log");
    const preview = formatConversationLogPreview(log[0]!, false, 40);
    expect(preview).toContain("#1");
    for (const line of preview.trimEnd().split("\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40);
    }

    const stateFile = join(makeTempDir("omp-zsh-log-state-"), "log-state.json");
    const initState: ConversationLogPickerState = {
      showAll: false,
      reverse: false,
      compactModel,
      rawModel,
      entries: log,
    };
    writeFileSync(stateFile, JSON.stringify(initState), "utf8");

    const rpcScript = resolve(import.meta.dir, "../src/rpc-cmd.ts");
    const runSub = (...args: string[]) =>
      Bun.spawnSync(["bun", rpcScript, args[0]!, "--", ...args.slice(1)], { stdout: "pipe", stderr: "pipe" });

    expect(runSub("log-toggle-all", stateFile).exitCode).toBe(0);
    expect(runSub("log-toggle-order", stateFile).exitCode).toBe(0);
    const promptRes = runSub("log-prompt", stateFile);
    expect(promptRes.exitCode).toBe(0);
    expect(promptRes.stdout.toString()).toContain("Newest");
    expect(promptRes.stdout.toString()).toContain("+raw");
    const renderRes = runSub("log-render", stateFile);
    expect(renderRes.exitCode).toBe(0);
    expect(renderRes.stdout.toString().trim().split("\n").length).toBeGreaterThanOrEqual(log.length);
    const filteredRender = runSub("log-render", stateFile, "scaffolded auth.ts");
    expect(filteredRender.exitCode).toBe(0);
    expect(filteredRender.stdout.toString().trim().split("\n")).toHaveLength(1);
    const emptyFilterReset = runSub("log-render", stateFile, "");
    expect(emptyFilterReset.exitCode).toBe(0);
    expect(emptyFilterReset.stdout.toString().trim().split("\n").length).toBeGreaterThanOrEqual(log.length);
    for (const query of ["HIDDEN_NEEDLE_XYZ scaffolded", "--model", "--", "user's detail"]) {
      const result = runSub("log-render", stateFile, query);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim().split("\n").map((line) => line.split("\t")[0]))
        .toEqual([`${fx.rootId}:a1`]);
    }
    const noMatch = runSub("log-render", stateFile, "nonexistent_token_xyz");
    expect(noMatch.exitCode).toBe(0);
    expect(noMatch.stdout.toString()).toBe("");
    expect(runSub("log-prompt", stateFile, "hidden_needle_xyz").stdout.toString()).toContain("Newest · +raw · 1");
    expect(runSub("log-header", stateFile, "hidden_needle_xyz").stdout.toString()).toContain("1 entry");
    const prevRes = runSub("log-preview", stateFile, log[0]!.key);
    expect(prevRes.exitCode).toBe(0);
    expect(prevRes.stdout.toString()).toContain("#1");
  });
});
