import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSuggestOmpArgs,
  cleanSuggestedCommand,
  parseSuggestArgs,
  readSmolModelFromFile,
  resolveSmolModel,
} from "../src/suggest.ts";

describe("cleanSuggestedCommand", () => {
  test("strips markdown code fences with zsh/sh/plain tags", () => {
    expect(cleanSuggestedCommand("```zsh\nfind . -name '*.ts'\n```")).toBe(
      "find . -name '*.ts'",
    );
    expect(cleanSuggestedCommand("```sh\ngit status -sb\n```")).toBe("git status -sb");
    expect(cleanSuggestedCommand("```\nls -la\n```")).toBe("ls -la");
    expect(cleanSuggestedCommand("```bash\r\nrg TODO src\r\n```")).toBe("rg TODO src");
  });

  test("strips leading $ or % prompt markers without mangling variables", () => {
    expect(cleanSuggestedCommand("$ git diff --stat")).toBe("git diff --stat");
    expect(cleanSuggestedCommand("% du -sh *")).toBe("du -sh *");
    expect(cleanSuggestedCommand("```sh\n$ $EDITOR ~/.zshrc\n```")).toBe("$EDITOR ~/.zshrc");
    expect(cleanSuggestedCommand("$EDITOR ~/.zshrc")).toBe("$EDITOR ~/.zshrc");
    expect(cleanSuggestedCommand("%1")).toBe("%1");
  });

  test("trims blank lines and outer whitespace", () => {
    expect(cleanSuggestedCommand("\n\n   echo hello   \n\n")).toBe("echo hello");
    expect(cleanSuggestedCommand("```zsh\n\n  $ ls -lh  \n\n```")).toBe("ls -lh");
  });

  test("preserves intentional multi-line commands and indentation", () => {
    const multiline = "```zsh\n$ find . -type f \\\n  -name '*.log' \\\n  -delete\n```";
    expect(cleanSuggestedCommand(multiline)).toBe(
      "find . -type f \\\n  -name '*.log' \\\n  -delete",
    );
  });

  test("returns empty string for blank or empty fenced output", () => {
    expect(cleanSuggestedCommand("")).toBe("");
    expect(cleanSuggestedCommand("   \n\t\n  ")).toBe("");
    expect(cleanSuggestedCommand("```\n```")).toBe("");
    expect(cleanSuggestedCommand("```sh\n\n```")).toBe("");
  });

  test("extracts fenced command when preceded by brief prose", () => {
    const raw = "Here is the command:\n```zsh\ntar -czf archive.tar.gz dir/\n```";
    expect(cleanSuggestedCommand(raw)).toBe("tar -czf archive.tar.gz dir/");
  });

  test("preserves heredoc commands containing backticks", () => {
    const heredoc = "cat <<'EOF' > note.md\n```sh\necho hi\n```\nEOF";
    expect(cleanSuggestedCommand(heredoc)).toBe(heredoc);
  });
});

describe("resolveSmolModel", () => {
  test("follows precedence: explicit > env > project config > global config > null", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-suggest-"));
    try {
      const projectDir = join(root, "project");
      const projectOmpDir = join(projectDir, ".omp");
      const agentDir = join(root, "agent");
      mkdirSync(projectOmpDir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });

      // Nothing configured -> null
      expect(
        resolveSmolModel({ env: {}, cwd: projectDir, agentDir }),
      ).toBeNull();

      // Global config (.yaml fallback)
      writeFileSync(
        join(agentDir, "config.yaml"),
        "modelRoles:\n  default: anthropic/claude-sonnet-4-5\n  smol: google/gemini-2.5-flash # fast\n",
      );
      expect(
        resolveSmolModel({ env: {}, cwd: projectDir, agentDir }),
      ).toBe("google/gemini-2.5-flash");

      // Global .yml takes priority over global .yaml
      writeFileSync(
        join(agentDir, "config.yml"),
        'modelRoles:\n  smol: "openai/gpt-4.1-mini"\n',
      );
      expect(
        resolveSmolModel({ env: {}, cwd: projectDir, agentDir }),
      ).toBe("openai/gpt-4.1-mini");

      // Project config overrides global config
      writeFileSync(
        join(projectOmpDir, "config.yml"),
        "theme: dark\nmodelRoles:\n  smol: anthropic/claude-haiku-4-5:low\nother:\n  smol: ignored/model\n",
      );
      expect(
        resolveSmolModel({ env: {}, cwd: projectDir, agentDir }),
      ).toBe("anthropic/claude-haiku-4-5:low");

      // PI_SMOL_MODEL env overrides project config
      expect(
        resolveSmolModel({
          env: { PI_SMOL_MODEL: "groq/llama-3.3-70b" },
          cwd: projectDir,
          agentDir,
        }),
      ).toBe("groq/llama-3.3-70b");

      // Explicit overrides env
      expect(
        resolveSmolModel({
          explicit: "openrouter/google/gemini:free",
          env: { PI_SMOL_MODEL: "groq/llama-3.3-70b" },
          cwd: projectDir,
          agentDir,
        }),
      ).toBe("openrouter/google/gemini:free");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("readSmolModelFromFile returns null for missing file or missing smol key", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-suggest-read-"));
    try {
      expect(readSmolModelFromFile(join(root, "missing.yml"))).toBeNull();

      const cfg = join(root, "config.yml");
      writeFileSync(cfg, "modelRoles:\n  default: anthropic/claude-sonnet-4-5\n");
      expect(readSmolModelFromFile(cfg)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("buildSuggestOmpArgs", () => {
  test("builds isolated one-shot omp flags without model", () => {
    const args = buildSuggestOmpArgs("find large files", {
      cwd: "/tmp/demo",
      shell: "zsh",
      platform: "linux",
    });

    expect(args.slice(0, 11)).toEqual([
      "omp",
      "-p",
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-rules",
      "--no-context-files",
      "--thinking",
      "off",
      "--system-prompt",
    ]);
    expect(args).not.toContain("--model");

    const sepIdx = args.indexOf("--");
    expect(sepIdx).toBe(12);
    expect(args[sepIdx + 1]).toContain("find large files");
    expect(args[sepIdx + 1]).toContain("/tmp/demo");
    expect(args[sepIdx + 1]).toContain("linux");
  });

  test("passes --model with default thinking off when model has no thinking suffix", () => {
    const args = buildSuggestOmpArgs("list git branches", {
      model: "google/gemini-2.5-flash",
      cwd: "/work",
    });

    const thinkingIdx = args.indexOf("--thinking");
    const modelIdx = args.indexOf("--model");
    expect(thinkingIdx).toBeGreaterThan(-1);
    expect(args[thinkingIdx + 1]).toBe("off");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(args[modelIdx + 1]).toBe("google/gemini-2.5-flash");
  });

  test("splits trailing thinking suffix from model spec and preserves non-thinking colons", () => {
    const withThinking = buildSuggestOmpArgs("show disk usage", {
      model: "anthropic/claude-haiku-4-5:low",
    });
    expect(withThinking[withThinking.indexOf("--model") + 1]).toBe(
      "anthropic/claude-haiku-4-5",
    );
    expect(withThinking[withThinking.indexOf("--thinking") + 1]).toBe("low");

    const withColonTag = buildSuggestOmpArgs("show disk usage", {
      model: "openrouter/google/gemini:free",
    });
    expect(withColonTag[withColonTag.indexOf("--model") + 1]).toBe(
      "openrouter/google/gemini:free",
    );
    expect(withColonTag[withColonTag.indexOf("--thinking") + 1]).toBe("off");
  });
});

describe("parseSuggestArgs", () => {
  test("parses --model, --cwd, and description after --", () => {
    expect(
      parseSuggestArgs(["--model", "google/gemini-2.5-flash", "--cwd", "/tmp", "--", "list", "--all", "files"]),
    ).toEqual({
      model: "google/gemini-2.5-flash",
      cwd: "/tmp",
      description: "list --all files",
    });
  });
});
