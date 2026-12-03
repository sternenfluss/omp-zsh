import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  NOTEPAD_KINDS,
  appendNotepadEntry,
  getOrchDir,
  hasStopFlag,
  readBoulderState,
  readNotepadDigest,
  readPlan,
  resolveWorkspaceRoot,
  type NotepadKind,
} from "./orch-state.ts";
import type { OmpExtensionAPI } from "../term-context-ext.ts";

export interface GlobRule {
  path: string;
  name: string;
  globs: string[];
  alwaysApply: boolean;
  body: string;
}

/**
 * Simple deterministic glob matcher supporting `*`, `**`, and `?` for `.omp/rules/*.md`.
 */
export function matchSimpleGlob(pattern: string, targetPath: string): boolean {
  const normPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const normTarget = targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
  let regexStr = "^";
  for (let i = 0; i < normPattern.length; i++) {
    const ch = normPattern[i]!;
    if (ch === "*" && normPattern[i + 1] === "*") {
      if (normPattern[i + 2] === "/") {
        regexStr += "(?:.*/)?";
        i += 2;
      } else {
        regexStr += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";
  try {
    return new RegExp(regexStr).test(normTarget);
  } catch {
    return false;
  }
}

function parseRuleMarkdown(filePath: string, name: string, raw: string): GlobRule | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;
  let globs: string[] = [];
  let alwaysApply = false;
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---", 4);
    if (end !== -1) {
      const fm = normalized.slice(4, end);
      body = normalized.slice(end + 4).trim();
      for (const line of fm.split("\n")) {
        const trimmed = line.trim();
        const mAlways = /^alwaysApply\s*:\s*(true|false)$/i.exec(trimmed);
        if (mAlways) {
          alwaysApply = mAlways[1]!.toLowerCase() === "true";
          continue;
        }
        const mGlobs = /^globs?\s*:\s*(.+)$/.exec(trimmed);
        if (mGlobs) {
          const val = mGlobs[1]!.trim();
          if (val.startsWith("[") && val.endsWith("]")) {
            globs.push(
              ...val
                .slice(1, -1)
                .split(",")
                .map((s) => s.trim().replace(/^["']|["']$/g, ""))
                .filter(Boolean),
            );
          } else {
            globs.push(val.replace(/^["']|["']$/g, ""));
          }
        }
      }
    }
  }

  if (globs.length === 0 && !alwaysApply) {
    // Plain rule file without globs defaults to alwaysApply
    alwaysApply = true;
  }
  if (!body) return null;
  return { path: filePath, name, globs, alwaysApply, body };
}

/**
 * Discovers glob-conditional rule files under `.omp/rules/*.md` and `.claude/rules/*.md`.
 */
export function discoverWorkspaceRules(cwd: string): GlobRule[] {
  const root = resolveWorkspaceRoot(cwd);
  const dirs = [join(root, ".omp", "rules"), join(root, ".claude", "rules")];
  const out: GlobRule[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".md") || file.startsWith(".")) continue;
      if (seen.has(file)) continue;
      const full = join(dir, file);
      try {
        if (!statSync(full).isFile()) continue;
        const parsed = parseRuleMarkdown(full, file.slice(0, -3), readFileSync(full, "utf8"));
        if (parsed) {
          seen.add(file);
          out.push(parsed);
        }
      } catch {
        // ignore unreadable rule file
      }
    }
  }
  return out;
}

export function selectMatchingRules(rules: readonly GlobRule[], referencedPaths: readonly string[]): GlobRule[] {
  return rules.filter((r) => {
    if (r.alwaysApply) return true;
    return referencedPaths.some((p) => r.globs.some((g) => matchSimpleGlob(g, p)));
  });
}

function buildBoulderParameters(pi: OmpExtensionAPI): unknown {
  if (pi.zod?.object) {
    return pi.zod.object({
      slug: pi.zod.string().optional().describe("Optional plan slug; defaults to active boulder plan."),
    });
  }
  if (pi.typebox?.Type) {
    const T = pi.typebox.Type;
    return T.Object({
      slug: T.Optional(T.String({ description: "Optional plan slug; defaults to active boulder plan." })),
    });
  }
  return {
    type: "object",
    properties: {
      slug: { type: "string", description: "Optional plan slug; defaults to active boulder plan." },
    },
    additionalProperties: false,
  };
}

function buildNotepadParameters(pi: OmpExtensionAPI): unknown {
  if (pi.zod?.object) {
    return pi.zod.object({
      kind: pi.zod
        .enum(["learnings", "decisions", "issues", "verification", "problems"])
        .describe("Notepad category to append to."),
      content: pi.zod.string().describe("Concise finding, invariant, decision, or verification receipt."),
      slug: pi.zod.string().optional().describe("Plan slug; defaults to active boulder plan."),
    });
  }
  if (pi.typebox?.Type) {
    const T = pi.typebox.Type;
    return T.Object({
      kind: T.Union(NOTEPAD_KINDS.map((k) => T.Literal(k))),
      content: T.String({ description: "Concise finding, invariant, decision, or verification receipt." }),
      slug: T.Optional(T.String({ description: "Plan slug; defaults to active boulder plan." })),
    });
  }
  return {
    type: "object",
    properties: {
      kind: { type: "string", enum: [...NOTEPAD_KINDS] },
      content: { type: "string" },
      slug: { type: "string" },
    },
    required: ["kind", "content"],
    additionalProperties: false,
  };
}

/**
 * Registers `v2-next` orchestration tools (`boulder_status`, `notepad_append`) and
 * opt-in deterministic discipline hooks (`OMP_ZSH_WRITE_GUARD=1`, `OMP_ZSH_RULES_INJECTOR=1`)
 * on the bundled `omp` extension API.
 */
export function registerOrchestrationExtensions(
  pi: OmpExtensionAPI,
  env: Record<string, string | undefined> = process.env,
  cwdOverride?: string,
): { toolsRegistered: boolean; writeGuardEnabled: boolean; rulesInjectorEnabled: boolean } {
  const baseCwd = cwdOverride || process.cwd();
  const orchActive = env.OMP_ZSH_ORCH === "1" || existsSync(getOrchDir(baseCwd));
  const writeGuardEnabled = env.OMP_ZSH_WRITE_GUARD === "1";
  const rulesInjectorEnabled = env.OMP_ZSH_RULES_INJECTOR === "1";

  let toolsRegistered = false;
  if (orchActive && typeof pi.registerTool === "function") {
    toolsRegistered = true;

    pi.registerTool({
      name: "boulder_status",
      label: "Boulder Plan Status",
      description:
        "Inspect active .omp-zsh/boulder.json plan state, unchecked tasks, and accumulated notepad wisdom.",
      parameters: buildBoulderParameters(pi),
      loadMode: "essential",
      approval: "read",
      async execute(_toolCallId, params) {
        const root = resolveWorkspaceRoot(baseCwd);
        const boulder = readBoulderState(root);
        const slug = typeof params?.slug === "string" && params.slug.trim() ? params.slug.trim() : boulder?.activePlan;
        const plan = slug ? readPlan(root, slug) : null;
        const digest = slug ? readNotepadDigest(root, slug, 3072) : "";
        const stopped = hasStopFlag(root);

        if (!boulder && !plan) {
          return {
            content: [{ type: "text", text: "No active boulder plan in this workspace." }],
            details: { active: false, stopped },
          };
        }
        const lines: string[] = [];
        if (boulder) {
          lines.push(
            `Boulder: ${boulder.activePlan} (status=${boulder.status}, ${boulder.completedCount}/${boulder.totalCount} done${stopped ? ", STOP FLAG SET" : ""})`,
          );
          if (boulder.worktreePath) lines.push(`Worktree: ${boulder.worktreePath}`);
        }
        if (plan) {
          lines.push(`Plan: ${plan.path} (${plan.doneCount}/${plan.totalCount})`);
          for (const cb of plan.checkboxes) {
            lines.push(`  [${cb.checked ? "x" : " "}] ${cb.index}. ${cb.title}`);
          }
        }
        if (digest) {
          lines.push("", "Notepads:", digest);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { active: true, slug, stopped, done: plan?.doneCount ?? 0, total: plan?.totalCount ?? 0 },
        };
      },
    });

    pi.registerTool({
      name: "notepad_append",
      label: "Append Plan Notepad",
      description:
        "Record a durable learning, architectural decision, issue, problem, or verification note in .omp-zsh/notepads/<plan>/<kind>.md.",
      parameters: buildNotepadParameters(pi),
      loadMode: "essential",
      approval: "write",
      async execute(_toolCallId, params) {
        const root = resolveWorkspaceRoot(baseCwd);
        const boulder = readBoulderState(root);
        const slug = typeof params?.slug === "string" && params.slug.trim() ? params.slug.trim() : boulder?.activePlan || "workspace";
        const rawKind = typeof params?.kind === "string" ? params.kind.trim() : "learnings";
        const kind: NotepadKind = NOTEPAD_KINDS.includes(rawKind as NotepadKind)
          ? (rawKind as NotepadKind)
          : "learnings";
        const content = typeof params?.content === "string" ? params.content.trim() : "";
        if (!content) {
          return { content: [{ type: "text", text: "Cannot append empty notepad entry." }], isError: true };
        }
        const path = appendNotepadEntry(root, slug, kind, content, { source: "tool" });
        return {
          content: [{ type: "text", text: `Recorded ${kind} entry in ${path}` }],
          details: { slug, kind, path },
        };
      },
    });
  }

  // Write-existing-file guard (OmO Tool Guard tier): blocks blind `write` overwrites of unread existing files
  if (writeGuardEnabled) {
    const readFiles = new Set<string>();
    pi.on("tool_call", (event, ctx) => {
      const ev = event as { toolName?: string; input?: Record<string, unknown> } | undefined;
      if (!ev?.toolName || !ev.input) return undefined;
      const workDir = ctx?.cwd || baseCwd;
      const rawPath = typeof ev.input.path === "string" ? ev.input.path : "";
      if (!rawPath) return undefined;
      // Strip optional line range suffix on `read` (e.g. foo.ts:1-50)
      const cleanPath = rawPath.replace(/:\d+(?:-\d+|\+\d+)?(?::raw)?$/, "").replace(/:raw$/, "");
      const abs = isAbsolute(cleanPath) ? cleanPath : resolve(workDir, cleanPath);

      if (ev.toolName === "read") {
        readFiles.add(abs);
        return undefined;
      }
      if (ev.toolName === "write" && existsSync(abs) && !readFiles.has(abs)) {
        return {
          block: true,
          reason: `write-existing-file-guard: '${relative(workDir, abs) || cleanPath}' already exists and has not been read in this session. Read it first or use 'edit'.`,
        };
      }
      return undefined;
    });
  }

  // Glob-conditional `.omp/rules/*.md` injector
  if (rulesInjectorEnabled) {
    let injected = false;
    pi.on("before_agent_start", (event, ctx) => {
      if (injected) return undefined;
      const workDir = ctx?.cwd || baseCwd;
      const rules = discoverWorkspaceRules(workDir);
      if (rules.length === 0) return undefined;
      const promptText = typeof (event as { prompt?: unknown })?.prompt === "string" ? String((event as { prompt?: unknown }).prompt) : "";
      // Extract candidate relative file paths mentioned in the prompt
      const pathMatches = promptText.match(/(?:^|[\s@("'`])([A-Za-z0-9._/-]+\.[A-Za-z0-9_-]+)/g) || [];
      const referenced = pathMatches.map((m) => m.replace(/^[\s@("'`]+/, ""));
      const matched = selectMatchingRules(rules, referenced);
      if (matched.length === 0) return undefined;
      injected = true;
      const xml = matched
        .map((r) => `<rule name="${r.name.replace(/"/g, "&quot;")}">\n${r.body}\n</rule>`)
        .join("\n\n");
      return {
        message: {
          customType: "omp-zsh-rules",
          content: `<workspace_rules>\n${xml}\n</workspace_rules>`,
          display: false,
          attribution: "agent",
          details: { count: matched.length, names: matched.map((r) => r.name) },
        },
      };
    });
  }

  return { toolsRegistered, writeGuardEnabled, rulesInjectorEnabled };
}
