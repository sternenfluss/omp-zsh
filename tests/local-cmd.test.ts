import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLintFixPrompt,
  buildPastePrompt,
  buildTestFixPrompt,
  detectLintCommand,
  detectTestCommand,
  readClipboard,
  stripAnsi,
  truncateCommandOutput,
  type ExecFn,
} from "../src/local-cmd.ts";

describe("Local inline command helpers (src/local-cmd.ts)", () => {
  test("detectTestCommand respects env override and detects bun/npm/cargo/pytest/go/Makefile", () => {
    const base = mkdtempSync(join(tmpdir(), "omp-zsh-local-test-"));
    try {
      expect(detectTestCommand(base, { OMP_ZSH_TEST_CMD: "vitest run" })).toBe("vitest run");
      expect(detectTestCommand(base, {})).toBeNull();

      // Bun project
      const bunDir = join(base, "bun-proj");
      mkdirSync(bunDir, { recursive: true });
      writeFileSync(join(bunDir, "bun.lock"), "");
      writeFileSync(
        join(bunDir, "package.json"),
        JSON.stringify({ scripts: { test: "bun test" } }),
      );
      expect(detectTestCommand(bunDir, {})).toBe("bun test");

      // Custom bun script
      writeFileSync(
        join(bunDir, "package.json"),
        JSON.stringify({ scripts: { test: "vitest run" } }),
      );
      expect(detectTestCommand(bunDir, {})).toBe("bun run test");

      // Bun script with extra flags uses `bun run test`
      writeFileSync(
        join(bunDir, "package.json"),
        JSON.stringify({ scripts: { test: "bun test --coverage" } }),
      );
      expect(detectTestCommand(bunDir, {})).toBe("bun run test");

      // npm placeholder script is ignored
      const npmPlaceholder = join(base, "npm-empty");
      mkdirSync(npmPlaceholder, { recursive: true });
      writeFileSync(
        join(npmPlaceholder, "package.json"),
        JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
      );
      expect(detectTestCommand(npmPlaceholder, {})).toBeNull();

      // Cargo
      const cargoDir = join(base, "cargo");
      mkdirSync(cargoDir, { recursive: true });
      writeFileSync(join(cargoDir, "Cargo.toml"), "[package]\nname='x'\n");
      expect(detectTestCommand(cargoDir, {})).toBe("cargo test");

      // Go
      const goDir = join(base, "go");
      mkdirSync(goDir, { recursive: true });
      writeFileSync(join(goDir, "go.mod"), "module example.com/x\n");
      expect(detectTestCommand(goDir, {})).toBe("go test ./...");

      // Python
      const pyDir = join(base, "py");
      mkdirSync(pyDir, { recursive: true });
      writeFileSync(join(pyDir, "pyproject.toml"), "[project]\nname='x'\n");
      expect(detectTestCommand(pyDir, {})).toBe("pytest");

      // Makefile
      const mkDir = join(base, "mk");
      mkdirSync(mkDir, { recursive: true });
      writeFileSync(join(mkDir, "Makefile"), "build:\n\techo hi\ntest:\n\techo ok\n");
      expect(detectTestCommand(mkDir, {})).toBe("make test");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("detectLintCommand respects env override and detects package scripts, clippy, ruff, go vet, and Makefile", () => {
    const base = mkdtempSync(join(tmpdir(), "omp-zsh-local-lint-"));
    try {
      expect(detectLintCommand(base, { OMP_ZSH_LINT_CMD: "biome check ." })).toBe("biome check .");
      expect(detectLintCommand(base, {})).toBeNull();

      const pkgDir = join(base, "pkg");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "pnpm-lock.yaml"), "");
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ scripts: { typecheck: "tsc --noEmit", lint: "eslint ." } }),
      );
      expect(detectLintCommand(pkgDir, {})).toBe("pnpm run lint");

      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }),
      );
      expect(detectLintCommand(pkgDir, {})).toBe("pnpm run typecheck");

      const cargoDir = join(base, "cargo");
      mkdirSync(cargoDir, { recursive: true });
      writeFileSync(join(cargoDir, "Cargo.toml"), "[package]\n");
      expect(detectLintCommand(cargoDir, {})).toBe("cargo clippy --all-targets");

      const pyDir = join(base, "py");
      mkdirSync(pyDir, { recursive: true });
      writeFileSync(join(pyDir, "pyproject.toml"), "[tool.ruff]\nline-length = 100\n");
      expect(detectLintCommand(pyDir, {})).toBe("ruff check .");

      const goDir = join(base, "go");
      mkdirSync(goDir, { recursive: true });
      writeFileSync(join(goDir, "go.mod"), "module x\n");
      expect(detectLintCommand(goDir, {})).toBe("go vet ./...");

      const mkDir = join(base, "mk");
      mkdirSync(mkDir, { recursive: true });
      writeFileSync(join(mkDir, "Makefile"), "lint:\n\tgolangci-lint run\n");
      expect(detectLintCommand(mkDir, {})).toBe("make lint");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("stripAnsi and truncateCommandOutput preserve head + tail and strip ANSI sequences", () => {
    expect(stripAnsi("\x1b[31mFAIL\x1b[0m \x1b]0;title\x07line1\r\nline2")).toBe(
      "FAIL line1\nline2",
    );

    const many = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join("\n");
    const res = truncateCommandOutput(many, 20, 16_384);
    expect(res.truncated).toBe(true);
    expect(res.totalLines).toBe(200);
    expect(res.text).toContain("line-1");
    expect(res.text).toContain("line-200");
    expect(res.text).toContain("truncated: 180 lines omitted");

    // Multi-byte UTF-8 byte truncation never splits codepoints into replacement chars
    const utf8Line = `start ${"é😀".repeat(200)} end`;
    const utf8Res = truncateCommandOutput(utf8Line, 160, 128);
    expect(utf8Res.truncated).toBe(true);
    expect(utf8Res.text).not.toContain("\uFFFD");
    expect(utf8Res.text.startsWith("start ")).toBe(true);
    expect(utf8Res.text.endsWith(" end")).toBe(true);
  });

  test("buildTestFixPrompt and buildLintFixPrompt choose safe backtick fences", () => {
    const testPrompt = buildTestFixPrompt("bun test", 1, "/repo", "Assertion ```failed``` here");
    expect(testPrompt).toContain("`bun test`");
    expect(testPrompt).toContain("exit code 1");
    expect(testPrompt).toContain("````");
    expect(testPrompt).toContain("Assertion ```failed``` here");

    const lintPrompt = buildLintFixPrompt("ruff check .", 2, "/repo", "E501 line too long");
    expect(lintPrompt).toContain("`ruff check .`");
    expect(lintPrompt).toContain("exit code 2");
    expect(lintPrompt).toContain("E501 line too long");
  });

  test("readClipboard handles WSL image & text, Wayland image, X11 text, and macOS image/text", () => {
    const tmp = mkdtempSync(join(tmpdir(), "omp-zsh-clip-test-"));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      // WSL image
      const wslImgExec: ExecFn = (cmd, args) => {
        if (cmd === "powershell.exe" && args.includes("-Sta")) {
          return { status: 0, stdout: Buffer.from(pngBytes.toString("base64") + "\r\n", "utf8") };
        }
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      const wslImg = readClipboard({
        platform: "linux",
        isWsl: true,
        env: {},
        tempDir: tmp,
        exec: wslImgExec,
      });
      expect(wslImg.kind).toBe("image");
      if (wslImg.kind === "image") {
        expect(wslImg.mimeType).toBe("image/png");
        expect(existsSync(wslImg.path)).toBe(true);
        expect(readFileSync(wslImg.path)).toEqual(pngBytes);
      }

      // WSL text fallback when no image
      const wslTxtExec: ExecFn = (cmd, args) => {
        if (cmd === "powershell.exe" && args.includes("-Sta")) {
          return { status: 0, stdout: Buffer.alloc(0) };
        }
        if (cmd === "powershell.exe") {
          return { status: 0, stdout: Buffer.from("TypeError: boom\r\n", "utf8") };
        }
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      expect(
        readClipboard({
          platform: "linux",
          isWsl: true,
          env: {},
          tempDir: tmp,
          exec: wslTxtExec,
        }),
      ).toEqual({ kind: "text", text: "TypeError: boom" });

      // Wayland image
      const wlExec: ExecFn = (cmd, args) => {
        if (cmd === "wl-paste" && args[0] === "--list-types") {
          return { status: 0, stdout: Buffer.from("text/plain\nimage/png\n", "utf8") };
        }
        if (cmd === "wl-paste" && args[0] === "--type" && args[1] === "image/png") {
          return { status: 0, stdout: pngBytes };
        }
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      const wlImg = readClipboard({
        platform: "linux",
        isWsl: false,
        env: { WAYLAND_DISPLAY: "wayland-0" },
        tempDir: tmp,
        exec: wlExec,
      });
      expect(wlImg.kind).toBe("image");

      // X11 text via xclip
      const x11Exec: ExecFn = (cmd, args) => {
        if (cmd === "xclip" && args.includes("TARGETS")) {
          return { status: 0, stdout: Buffer.from("UTF8_STRING\n", "utf8") };
        }
        if (cmd === "xclip" && args.includes("-o")) {
          return { status: 0, stdout: Buffer.from("copied stack trace", "utf8") };
        }
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      expect(
        readClipboard({
          platform: "linux",
          isWsl: false,
          env: { DISPLAY: ":0" },
          tempDir: tmp,
          exec: x11Exec,
        }),
      ).toEqual({ kind: "text", text: "copied stack trace" });

      // macOS pngpaste + pbpaste
      const macImgExec: ExecFn = (cmd, args) => {
        if (cmd === "pngpaste" && args[0]) {
          writeFileSync(args[0], pngBytes);
          return { status: 0, stdout: Buffer.alloc(0) };
        }
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      const macImg = readClipboard({
        platform: "darwin",
        isWsl: false,
        env: {},
        tempDir: tmp,
        exec: macImgExec,
      });
      expect(macImg.kind).toBe("image");

      const macTxtExec: ExecFn = (cmd) => {
        if (cmd === "pbpaste") return { status: 0, stdout: Buffer.from("hello mac", "utf8") };
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      expect(
        readClipboard({
          platform: "darwin",
          isWsl: false,
          env: {},
          tempDir: tmp,
          exec: macTxtExec,
        }),
      ).toEqual({ kind: "text", text: "hello mac" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("buildPastePrompt formats image @file tokens and fenced text prompts cleanly", () => {
    const imgBare = buildPastePrompt({
      kind: "image",
      path: "/tmp/omp-zsh-paste-abc.png",
      mimeType: "image/png",
      bytes: 2048,
    });
    expect(imgBare.prompt).toBe("@/tmp/omp-zsh-paste-abc.png Please inspect this pasted image.");
    expect(imgBare.cleanupPath).toBe("/tmp/omp-zsh-paste-abc.png");
    expect(imgBare.summary).toBe("Pasted image (2.0 KB PNG)");

    const imgWithPrompt = buildPastePrompt(
      { kind: "image", path: "/tmp/shot.png", mimeType: "image/png", bytes: 512 },
      "Why is the layout misaligned?",
    );
    expect(imgWithPrompt.prompt).toBe("@/tmp/shot.png Why is the layout misaligned?");

    const txtBare = buildPastePrompt({ kind: "text", text: "fix this error" });
    expect(txtBare.prompt).toBe("fix this error");
    expect(txtBare.cleanupPath).toBeUndefined();
    expect(txtBare.summary).toBe("Pasted text (1 line, 14 chars)");

    const txtWithPrompt = buildPastePrompt(
      { kind: "text", text: "line1\n```js\nx\n```" },
      "Explain this",
    );
    expect(txtWithPrompt.prompt).toContain("Explain this\n\n````\nline1\n```js\nx\n```\n````");
  });

  test("CLI format-failure and detect-test work end-to-end", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-local-cli-"));
    try {
      const outFile = join(dir, "fail.log");
      writeFileSync(outFile, "\x1b[31mFAIL\x1b[0m tests/foo.test.ts\n");
      const res = spawnSync(
        "bun",
        [
          "src/local-cmd.ts",
          "format-failure",
          "--kind",
          "test",
          "--cmd",
          "bun test",
          "--exit",
          "1",
          "--cwd",
          dir,
          "--output-file",
          outFile,
        ],
        { encoding: "utf8" },
      );
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("`bun test`");
      expect(res.stdout).toContain("FAIL tests/foo.test.ts");
      expect(res.stdout).not.toContain("\x1b[31m");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
