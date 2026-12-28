import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { draftContext, inspectDraft, reviewFrame } from "../src/next/intent-review.ts";
import { paintDraft } from "../src/next/intent-preview.ts";

const plugin = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "omp-zsh-intent-"));
  dirs.push(cwd);
  const agent = join(cwd, "agent");
  mkdirSync(join(cwd, ".omp/agents"), { recursive: true });
  mkdirSync(join(agent, "agents"), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: cwd, LANG: "C.UTF-8", PI_CODING_AGENT_DIR: agent,
    OMP_ZSH_TERM_CONTEXT: "0", OMP_ZSH_DAEMON: "0", OMP_ZSH_INTENT_GATE: "1" };
  function zsh(body: string) {
    const p = Bun.spawnSync(["zsh", "-fc", `source "${plugin}"
      _omp_zsh_dim() { print -ru2 -- "$1"; }
      bun() {
        if [[ "$1" == */src/runner.ts ]]; then
          shift
          print -rN -- "$@"
          return 0
        fi
        command bun "$@"
      }
      ${body}`], { cwd, env, stdout: "pipe", stderr: "pipe" });
    return { status: p.exitCode, args: p.stdout.toString().split("\0").slice(0, -1), error: p.stderr.toString() };
  }
  return { cwd, agent, env, zsh };
}

test("editor projects only objectives, preserves quoted flag values and ZLE's Unicode coordinates", () => {
  const { cwd, env } = fixture();
  const ctx = draftContext(cwd, env);
  const raw = `:ralph --check 'echo orchestrate' 'explain 𐐀 chillax'`;
  const review = reviewFrame(["", raw, "--check", "--check", "'echo orchestrate'", "echo orchestrate", "'explain 𐐀 chillax'", "explain 𐐀 chillax"], ctx);
  expect(review.action).toBe("confirm");
  expect(review.spans.filter(s => s.tone === "warn").map(s => Array.from(raw).slice(s.from, s.to).join(""))).toEqual(["chillax"]);
  for (const cmd of [":run echo orchestrate", ":!echo ultrathink", "::diff chillax", "print orchestrate", ": /skill:orchestrate"]) {
    expect(inspectDraft(cmd, [], ctx).spans).toEqual([]);
  }
  const native = inspectDraft(":plan native on", [{ raw: "native", value: "native" }, { raw: "on", value: "on" }], ctx);
  expect(native.hint).toContain("Native OMP planning");
  expect(native.hint).not.toContain("read-only plan");
  expect(reviewFrame(["", ":review"], ctx).hint).toContain("one turn");
  expect(reviewFrame(["", ":diff --ask turn", "--ask", "--ask", "turn", "turn"], ctx).hint).toContain("Git review");
  expect(reviewFrame(["", ":diff -- --ask", "--", "--", "--ask", "--ask"], ctx).hint).toBe("");
  const alias = inspectDraft(":orchestrate fix", [], ctx);
  expect(alias.action).toBe("send");
  expect(alias.spans).toContainEqual({ from: 1, to: 12, tone: "orchestrate" });
  expect(inspectDraft(":ask orchestrate fix", [], ctx).spans.some(s => s.tone === "orchestrate")).toBe(false);
});

test("explicit mode cannot be bypassed by Enter; occupied slots can authorize just one word", () => {
  const { cwd, env } = fixture();
  const ctx = draftContext(cwd, { ...env, OMP_ZSH_MAGIC_KEYWORDS: "explicit" });
  expect(inspectDraft(": orchestrate the fix", [], ctx).action).toBe("edit");
  const line = ":ulw orchestrate it then chillax";
  expect(inspectDraft(line, [], ctx).authorize).toBe("orchestrate");
  expect(inspectDraft(line, [], ctx, ["orchestrate"]).authorize).toBe("chillax");
  expect(inspectDraft(line, [], ctx, ["orchestrate", "chillax"]).action).toBe("send");
});

test("shimmer sweeps one palette color while gradient sweeps hues in intent direction", () => {
  const { cwd, env } = fixture();
  const ctx = draftContext(cwd, env);
  for (const [line, expectedDirection] of [[": ultrathink test", -1], [":ultrawork check", 1]] as const) {
    const review = inspectDraft(line, [], ctx);
    const ranges = (mode: "shimmer" | "gradient" | "static", phase: number) => paintDraft(review, mode, phase, true).ranges;
    const beam = ranges("shimmer", 0);
    const beamNext = ranges("shimmer", 3);
    const solid = ranges("static", 0);
    expect(new Set(beam.map(s => s.split(" ")[2])).size).toBe(1);
    expect(new Set(solid.map(s => s.split(" ")[2])).size).toBe(1);
    expect(solid[0]!.split(" ")[2]).toBe(beam[0]!.split(" ")[2]);
    const beamStart = Number(beam[0]!.split(" ")[0]);
    const nextStart = Number(beamNext[0]!.split(" ")[0]);
    expect(Math.sign(nextStart - beamStart)).toBe(expectedDirection);
    const gradient = ranges("gradient", 0);
    const gradientNext = ranges("gradient", 1);
    expect(new Set(gradient.map(s => s.split(" ")[2])).size).toBeGreaterThan(3);
    if (expectedDirection < 0) {
      expect(gradientNext[0]!.split(" ")[2]).toBe(gradient[1]!.split(" ")[2]);
    } else {
      expect(gradient[0]!.split(" ")[2]).toBe(gradientNext[1]!.split(" ")[2]);
    }
    expect(paintDraft(review, "off", 0, true).ranges).toEqual([]);
    expect(paintDraft(review, "static", 1, true).moving).toBe(false);
  }
  const mixed = inspectDraft(":ulw please orchestrate it", [], ctx);
  expect(paintDraft(mixed, "gradient", 2, true).moving).toBe(false);
  expect(paintDraft(mixed, "gradient", 2, true, true).moving).toBe(true);
});

test("plugin keywords and workflows keep distinct colors without changing warning cues", () => {
  const { cwd, env } = fixture();
  const ctx = draftContext(cwd, env);
  const review = (line: string) => reviewFrame(["", line, "fix", "fix"], ctx);
  for (const rgb of [false, true]) {
    const colors = (line: string) => paintDraft(review(line), "gradient", 0, rgb).ranges.map(s => s.split(" ")[2]);
    const drafts = [": ulw fix", ": ultrawork fix", ": think hard fix", ": deep think fix", ": megathink fix",
      ":goal fix", ":ralph fix", ":verify fix", ":plan fix", ":uplan fix", ":hyperplan fix"];
    const ramps = drafts.map(colors);
    for (const ramp of ramps) expect(new Set(ramp).size).toBeGreaterThan(1);
    expect(new Set(ramps.map(ramp => ramp[0])).size).toBe(drafts.length);
    expect(colors(":ulw fix")).toEqual(colors(": ulw fix"));
    expect(colors(":ultrawork fix")).toEqual(colors(": ultrawork fix"));
    expect(colors(": think  hard fix")[0]).toBe(colors(": think hard fix")[0]);
    expect(colors(": THINK HARD fix")).toEqual(["fg=yellow,underline"]);
    expect(colors(":loop fix")[0]).toBe(colors(":ralph fix")[0]);
    expect(colors(": explain megathink")).toEqual(["fg=yellow,underline"]);
  }
});

test("disabled resident planning cannot fall back to a one-shot prompt", () => {
  const { zsh } = fixture();
  for (const command of [":plan native on", ": /plan on"]) {
    const disabled = zsh(`_omp_zsh_dispatch '${command}'`);
    expect(disabled.status).toBe(1);
    expect(disabled.error).toContain("resident daemon");
    expect(disabled.args).toEqual([]);
  }
});

test("a custom or disabled agent reserves its alias; one-turn actor outranks the sticky one", () => {
  const { cwd, agent, zsh } = fixture();
  writeFileSync(join(cwd, ".omp/agents/writer.md"), `---\nname: writer\naliases: [orchestrate]\nmode: primary\nmodel: local/docs\ntools: [read, edit]\n---\nWrite documentation.`);
  const result = zsh(`OMP_ZSH_AGENT=ask; _omp_zsh_dispatch ':orchestrate ulw revise it'`);
  expect(result.args.at(-1)).toBe("ulw revise it");
  expect(result.args).toContain("local/docs");
  expect(result.args).toContain("read,edit");
  const directive = result.args[result.args.indexOf("--append-system-prompt") + 1]!;
  expect(directive).toContain("Write documentation.");
  expect(directive.match(/ULTRAWORK MODE ACTIVE/g)).toHaveLength(1);
  expect(result.args).toContain("high");
  writeFileSync(join(agent, "config.yml"), "task:\n  disabledAgents: [writer]\n");
  expect(zsh(`_omp_zsh_dispatch ':orchestrate run it'`).status).toBe(1);
  expect(zsh(`OMP_ZSH_AGENT=writer; _omp_zsh_dispatch ': run it'`).args).toEqual([]);
});

test("single compilation: no duplicated excerpts, pinned effort or native notices; inline data stays inert", () => {
  const { cwd, agent, zsh } = fixture();
  writeFileSync(join(cwd, "sample.txt"), "this is an excerpt\n");
  const data = zsh(`OMP_ZSH_MODEL_OVERRIDE=local/docs:low; _omp_zsh_dispatch ':ulw ulw @sample.txt#L1 $(echo literal)'`);
  expect(data.status).toBe(0);
  expect(data.args).toContain("local/docs:low");
  expect(data.args).not.toContain("--thinking");
  expect(data.args.at(-1)!.match(/this is an excerpt/g)).toHaveLength(1);
  expect(data.args.at(-1)).toContain("$(echo literal)");
  expect(data.args.join(" ").match(/ULTRAWORK MODE ACTIVE/g)).toHaveLength(1);
  expect(zsh(`OMP_ZSH_AGENT=scout; _omp_zsh_dispatch ':ulw fix'`).status).toBe(1);
  expect(zsh(`_omp_zsh_dispatch ':ultrathink test'`).args.slice(-2)).toEqual(["--", "ultrathink test"]);
  expect(zsh(`_omp_zsh_dispatch ':0 ultrathink test'`).args).not.toContain("--thinking");
  writeFileSync(join(agent, "config.yml"), "magicKeywords:\n  workflow: false\n");
  expect(zsh(`_omp_zsh_dispatch ':workflowz test'`).status).toBe(1);
});

test("literalization expands collapsed user paste visibly without editing check commands", () => {
  const { zsh } = fixture();
  const result = zsh(`zle() { :; }
    PENDING=0 KEYS_QUEUED_COUNT=0 LASTWIDGET=self-insert
    _OMP_ZSH_PASTE_STORE[1]='What does orchestrate mean?'
    BUFFER=":ralph --check 'echo chillax' [Paste #1]"
    _omp_zsh_expand_paste_markers "$BUFFER"
    _omp_zsh_guard_accept "$REPLY" && exit 8
    _omp_zsh_literal_widget
    print -rN -- "$BUFFER"`);
  expect(result.args).toEqual([":ralph --check 'echo chillax' What does `orchestrate` mean?"]);
});
