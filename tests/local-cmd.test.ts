import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBrowserLaunchCommand,
  buildLintFixPrompt,
  buildPastePrompt,
  buildTestFixPrompt,
  detectLintCommand,
  detectTestCommand,
  extractSessionUrls,
  formatInlineClipboardInsert,
  getSessionArtifactsDir,
  listSessionArtifacts,
  readClipboard,
  resolveArtifactChoice,
  resolveBrowseUrl,
  windowsPathToWslPath,
  stripAnsi,
  truncateCommandOutput,
  type ExecFn,
  type SessionArtifact,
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

describe("Session artifact commands", () => {
  test("getSessionArtifactsDir removes only a trailing .jsonl suffix, case-insensitively", () => {
    expect(getSessionArtifactsDir("sessions/2026-04-10T12-30-00_id.jsonl")).toBe("sessions/2026-04-10T12-30-00_id");
    expect(getSessionArtifactsDir("sessions/chat.JSONL")).toBe("sessions/chat");
    expect(getSessionArtifactsDir("sessions.jsonl/chat.other")).toBe("sessions.jsonl/chat.other");
  });

  test("listSessionArtifacts returns recursive file metadata sorted by mtime and path", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-artifacts-"));
    try {
      const root = join(dir, "chat");
      const sessionFile = `${root}.jsonl`;
      expect(listSessionArtifacts(sessionFile)).toEqual([]);
      mkdirSync(join(root, "notes"), { recursive: true });
      mkdirSync(join(root, ".private"));
      const newest = join(root, "notes", "PLAN.md");
      const date = new Date("2026-04-10T12:00:00.000Z");
      for (const path of [join(root, "a.txt"), join(root, "z.txt"), newest]) {
        writeFileSync(path, "plan");
        utimesSync(path, date, path === newest ? new Date(date.getTime() + 1000) : date);
      }
      writeFileSync(join(root, ".secret"), "hidden");
      writeFileSync(join(root, ".private", "notes.txt"), "hidden directory");

      const artifacts = listSessionArtifacts(sessionFile);
      expect(artifacts.map(({ relPath }) => relPath)).toEqual(["notes/PLAN.md", "a.txt", "z.txt"]);
      expect(artifacts[0]).toEqual({
        name: "PLAN.md",
        relPath: "notes/PLAN.md",
        absPath: newest,
        size: 4,
        mtimeMs: date.getTime() + 1000,
      });
      expect(listSessionArtifacts(sessionFile, true).map(({ relPath }) => relPath)).toContain(".private/notes.txt");
      expect(listSessionArtifacts(sessionFile, true).map(({ relPath }) => relPath)).toContain(".secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveArtifactChoice handles local refs, exact paths/names, and ambiguous fuzzy matches", () => {
    const artifacts: SessionArtifact[] = ["notes/PLAN.md", "notes/plan-summary.md", "older/PLAN.md", "README.md"]
      .map((relPath, index) => ({
        name: relPath.split("/").at(-1)!,
        relPath,
        absPath: `/session/${relPath}`,
        size: 12,
        mtimeMs: 1000 - index,
      }));
    expect(resolveArtifactChoice(artifacts)).toEqual({ matches: artifacts });
    expect(resolveArtifactChoice(artifacts, "local://notes/PLAN.md")).toEqual({ artifact: artifacts[0] });
    expect(resolveArtifactChoice(artifacts.slice(0, 2), "local://PLAN.md")).toEqual({ artifact: artifacts[0] });
    expect(resolveArtifactChoice(artifacts, "PLAN.md")).toEqual({ matches: [artifacts[0], artifacts[2]] });
    expect(resolveArtifactChoice(artifacts, "SUMMary")).toEqual({ artifact: artifacts[1] });
    expect(resolveArtifactChoice(artifacts, "NoTeS/")).toEqual({ matches: artifacts.slice(0, 2) });
    expect(resolveArtifactChoice(artifacts, "missing").error).toContain("missing");
  });

  test(":local prints single choices, lists ambiguous artifacts on stderr, and accepts hidden paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-artifact-cli-"));
    try {
      const root = join(dir, "chat");
      const run = (...query: string[]) => spawnSync(process.execPath, [
        "src/local-cmd.ts", "local", "--session-file", `${root}.jsonl`, "--", ...query,
      ], { encoding: "utf8" });
      expect(run().stderr).toContain("No artifacts");

      mkdirSync(join(root, ".hidden"), { recursive: true });
      const plan = join(root, "PLAN draft.md");
      const secret = join(root, ".hidden", "notes.md");
      writeFileSync(plan, "draft");
      writeFileSync(secret, "hidden notes");
      expect(run()).toMatchObject({ status: 0, stdout: `${plan}\n`, stderr: "" });
      expect(run("local://.hidden/notes.md")).toMatchObject({ status: 0, stdout: `${secret}\n`, stderr: "" });

      writeFileSync(join(root, "PLAN.md"), "final");
      expect(run("local://PLAN", "draft.md")).toMatchObject({ status: 0, stdout: `${plan}\n`, stderr: "" });
      const ambiguous = run("plan");
      expect(ambiguous).toMatchObject({ status: 1, stdout: "" });
      expect(ambiguous.stderr).toContain("PLAN draft.md  5 B");
      expect(ambiguous.stderr).toContain("PLAN.md");
      expect(ambiguous.stderr).not.toContain(".hidden");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Session browser commands", () => {
  const latest = "https://docs.example.test/latest?foo=1&bar=2";
  const shared = "https://docs.example.test/shared";
  const older = "http://news.example.test/older";

  test("extractSessionUrls deduplicates newest-first, ignoring old branches and user messages", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-session-links-"));
    try {
      const sessionFile = join(dir, "chat.jsonl");
      expect(extractSessionUrls(sessionFile)).toEqual([]);
      writeFileSync(sessionFile, [
        { type: "message", message: { role: "assistant", content: "https://example.test/pre-reset" } },
        { type: "reset_boundary" },
        { type: "message", message: { role: "assistant", content: `Older ${older}, also ${shared}.` } },
        { type: "message", message: { role: "user", content: "https://example.test/user-link" } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: `[Shared](${shared}) and [Latest](${latest})` }] } },
      ].map((entry) => JSON.stringify(entry)).join("\n"));
      expect(extractSessionUrls(sessionFile)).toEqual([latest, shared, older].map((url) => ({ url, label: url })));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveBrowseUrl handles direct URLs, newest-first indexes, labels, and substring matches", () => {
    const urls = [
      { url: latest, label: "Reference" },
      { url: shared, label: "Manual" },
      { url: older, label: "News Archives" },
    ];
    expect(resolveBrowseUrl([], latest)).toEqual({ url: latest });
    expect(resolveBrowseUrl([], "http://other.example.test/")).toEqual({ url: "http://other.example.test/" });
    expect(resolveBrowseUrl([]).error).toContain("No links");
    expect(resolveBrowseUrl(urls.slice(0, 1))).toEqual({ url: latest });
    expect(resolveBrowseUrl(urls)).toEqual({ matches: urls });
    expect(resolveBrowseUrl(urls, "1")).toEqual({ url: latest });
    expect(resolveBrowseUrl(urls, "3")).toEqual({ url: older });
    expect(resolveBrowseUrl(urls, "0").error).toBeDefined();
    expect(resolveBrowseUrl(urls, "4").error).toBeDefined();
    expect(resolveBrowseUrl(urls, "ARCHIVES")).toEqual({ url: older });
    expect(resolveBrowseUrl(urls, "SHARED")).toEqual({ url: shared });
    expect(resolveBrowseUrl(urls, "docs.example")).toEqual({ matches: urls.slice(0, 2) });
    expect(resolveBrowseUrl(urls, "missing").error).toContain("missing");
  });

  test("buildBrowserLaunchCommand uses the available WSL and Linux fallbacks", () => {
    const wsl = { platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } } as const;
    const linux = { platform: "linux", isWsl: false } as const;
    expect(buildBrowserLaunchCommand(latest, { ...wsl, hasCmd: () => true })).toEqual({ cmd: "wslview", args: [latest] });
    expect(buildBrowserLaunchCommand(latest, { ...wsl, hasCmd: (name) => name !== "wslview" })).toEqual({
      cmd: "powershell.exe", args: ["-NoProfile", "-Command", "Start-Process", latest],
    });
    expect(buildBrowserLaunchCommand(latest, { ...wsl, hasCmd: (name) => name === "cmd.exe" })).toEqual({
      cmd: "cmd.exe", args: ["/c", "start", "", latest],
    });
    expect(buildBrowserLaunchCommand(latest, { ...linux, hasCmd: () => true })).toEqual({ cmd: "xdg-open", args: [latest] });
    expect(buildBrowserLaunchCommand(latest, { ...linux, hasCmd: (name) => name === "gio" })).toEqual({ cmd: "gio", args: ["open", latest] });
    expect(buildBrowserLaunchCommand(latest, { ...linux, hasCmd: (name) => name === "sensible-browser" })).toEqual({
      cmd: "sensible-browser", args: [latest],
    });
    expect(buildBrowserLaunchCommand(latest, { ...linux, hasCmd: () => false })).toBeNull();
  });

  test("buildBrowserLaunchCommand uses macOS open and Windows start", () => {
    expect(buildBrowserLaunchCommand(latest, { platform: "darwin" })).toEqual({ cmd: "open", args: [latest] });
    expect(buildBrowserLaunchCommand(latest, { platform: "win32" })).toEqual({ cmd: "cmd.exe", args: ["/c", "start", "", latest] });
  });

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    ":browse launches the latest link without a TTY and displays the URL",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "omp-zsh-browse-cli-"));
      const watcher = watch(dir, { persistent: false });
      try {
        const sessionFile = join(dir, "chat.jsonl");
        const launched = join(dir, "opened.txt");
        writeFileSync(sessionFile, [older, latest].map((url) => JSON.stringify({
          type: "message", message: { role: "assistant", content: url },
        })).join("\n"));
        for (const opener of ["open", "xdg-open", "wslview"]) {
          writeFileSync(join(dir, opener), [
            "#!/bin/sh",
            'printf "%s\\n" "$1" > "$BROWSER_ARG_FILE.tmp"',
            '/bin/mv "$BROWSER_ARG_FILE.tmp" "$BROWSER_ARG_FILE"',
            "",
          ].join("\n"), { mode: 0o700 });
        }
        const { promise: opened, resolve, reject } = Promise.withResolvers<void>();
        watcher.once("error", reject);
        watcher.on("change", (_, filename) => {
          if (filename === "opened.txt") resolve();
        });
        const result = spawnSync(process.execPath, ["src/local-cmd.ts", "browse", "--session-file", sessionFile], {
          encoding: "utf8",
          env: { ...process.env, PATH: dir, BROWSER_ARG_FILE: launched },
        });
        expect(result).toMatchObject({ status: 0, stdout: `Opened ${latest}\n`, stderr: "" });
        await opened;
        expect(readFileSync(launched, "utf8")).toBe(`${latest}\n`);
      } finally {
        watcher.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("windowsPathToWslPath, WSL FileDropList, imageOnly, and formatInlineClipboardInsert work cleanly", () => {
    expect(windowsPathToWslPath("C:\\Users\\ukyo\\Desktop\\my shot.png")).toBe("/mnt/c/Users/ukyo/Desktop/my shot.png");
    expect(windowsPathToWslPath("D:/work/a.ts")).toBe("/mnt/d/work/a.ts");
    expect(windowsPathToWslPath("/tmp/posix.png")).toBe("/tmp/posix.png");

    const execDrop: ExecFn = (cmd, args) => {
      if (cmd === "powershell.exe" && args.includes("-Sta")) {
        return {
          status: 0,
          stdout: Buffer.from("OMP_ZSH_FILE_DROP\r\nC:\\Users\\ukyo\\a.png\r\nC:\\Users\\ukyo\\my shot.png\r\n"),
        };
      }
      return { status: 1, stdout: Buffer.alloc(0) };
    };
    const dropClip = readClipboard({ platform: "linux", isWsl: true, exec: execDrop });
    expect(dropClip).toEqual({
      kind: "files",
      paths: ["/mnt/c/Users/ukyo/a.png", "/mnt/c/Users/ukyo/my shot.png"],
    });
    const inlineDrop = formatInlineClipboardInsert(dropClip);
    expect(inlineDrop.kind).toBe("files");
    expect(inlineDrop.insert).toBe('@/mnt/c/Users/ukyo/a.png @"/mnt/c/Users/ukyo/my shot.png" ');

    // imageOnly skips text fallback when no image/files exist
    let textCalled = false;
    const execTextOnly: ExecFn = (cmd, args) => {
      if (cmd === "powershell.exe" && args.includes("-Sta")) {
        return { status: 0, stdout: Buffer.alloc(0) };
      }
      textCalled = true;
      return { status: 0, stdout: Buffer.from("plain text") };
    };
    const emptyImg = readClipboard({ platform: "linux", isWsl: true, imageOnly: true, exec: execTextOnly });
    expect(emptyImg.kind).toBe("empty");
    expect(textCalled).toBe(false);
  });
});
