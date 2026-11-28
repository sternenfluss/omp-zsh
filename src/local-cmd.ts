#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RESET = "\x1b[0m";
const RED = "\x1b[31m";

export type ExecResult = {
  status: number | null;
  stdout: Buffer;
};

export type ExecFn = (cmd: string, args: string[]) => ExecResult;

export type ClipboardResult =
  | { kind: "image"; path: string; mimeType: string; bytes: number }
  | { kind: "text"; text: string }
  | { kind: "empty"; reason?: string };

export interface ReadClipboardOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  tempDir?: string;
  exec?: ExecFn;
  isWsl?: boolean;
}

const IMAGE_MIMES: Array<{ mime: string; ext: string }> = [
  { mime: "image/png", ext: ".png" },
  { mime: "image/jpeg", ext: ".jpg" },
  { mime: "image/webp", ext: ".webp" },
  { mime: "image/gif", ext: ".gif" },
];

function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function defaultExec(cmd: string, args: string[]): ExecResult {
  const res = spawnSync(cmd, args, {
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 25 * 1024 * 1024,
  });
  if (res.error) return { status: null, stdout: Buffer.alloc(0) };
  const stdout = Buffer.isBuffer(res.stdout)
    ? res.stdout
    : typeof res.stdout === "string"
      ? Buffer.from(res.stdout, "utf8")
      : Buffer.alloc(0);
  return { status: res.status, stdout };
}

function detectPackageManager(cwd: string): "bun" | "pnpm" | "yarn" | "npm" {
  if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) return "bun";
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  return "npm";
}

function readPackageJsonScripts(cwd: string): Record<string, string> | null {
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const scripts = parsed.scripts;
    if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return null;
  }
}

function makefileHasTarget(cwd: string, target: string): boolean {
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) {
    const p = join(cwd, name);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, "utf8");
      const re = new RegExp(`^${target}\\s*:`, "m");
      if (re.test(content)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function detectTestCommand(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env.OMP_ZSH_TEST_CMD?.trim();
  if (override) return override;

  const scripts = readPackageJsonScripts(cwd);
  if (scripts) {
    const pm = detectPackageManager(cwd);
    const testScript = scripts.test;
    if (testScript && !/no test specified/i.test(testScript)) {
      if (pm === "bun") {
        return /^bun\s+test$/.test(testScript) ? "bun test" : "bun run test";
      }
      if (pm === "pnpm") return "pnpm test";
      if (pm === "yarn") return "yarn test";
      return "npm test";
    }
    if (pm === "bun" && (existsSync(join(cwd, "tests")) || existsSync(join(cwd, "test")))) {
      return "bun test";
    }
  }

  if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test";
  if (
    existsSync(join(cwd, "pytest.ini")) ||
    existsSync(join(cwd, "pyproject.toml")) ||
    existsSync(join(cwd, "setup.cfg"))
  ) {
    return "pytest";
  }
  if (existsSync(join(cwd, "go.mod"))) return "go test ./...";
  if (makefileHasTarget(cwd, "test")) return "make test";
  return null;
}

export function detectLintCommand(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env.OMP_ZSH_LINT_CMD?.trim();
  if (override) return override;

  const scripts = readPackageJsonScripts(cwd);
  if (scripts) {
    const pm = detectPackageManager(cwd);
    for (const key of ["lint", "typecheck", "check"]) {
      if (scripts[key]) {
        if (pm === "bun") return `bun run ${key}`;
        if (pm === "pnpm") return `pnpm run ${key}`;
        if (pm === "yarn") return `yarn ${key}`;
        return `npm run ${key}`;
      }
    }
  }

  if (existsSync(join(cwd, "Cargo.toml"))) return "cargo clippy --all-targets";
  if (existsSync(join(cwd, "ruff.toml")) || existsSync(join(cwd, ".ruff.toml"))) {
    return "ruff check .";
  }
  const pyprojectPath = join(cwd, "pyproject.toml");
  if (existsSync(pyprojectPath)) {
    try {
      const text = readFileSync(pyprojectPath, "utf8");
      if (/\[tool\.ruff\]|\bruff\b/.test(text)) return "ruff check .";
    } catch {
      // ignore
    }
  }
  if (existsSync(join(cwd, "go.mod"))) return "go vet ./...";
  if (makefileHasTarget(cwd, "lint")) return "make lint";
  return null;
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

export function truncateCommandOutput(
  rawText: string,
  maxLines = 160,
  maxBytes = 16_384,
): { text: string; truncated: boolean; totalLines: number } {
  const clean = stripAnsi(rawText).trimEnd();
  if (!clean) return { text: "", truncated: false, totalLines: 0 };

  const lines = clean.split("\n");
  const totalLines = lines.length;
  let result = clean;
  let truncated = false;

  if (lines.length > maxLines) {
    const headCount = Math.max(1, Math.floor(maxLines * 0.35));
    const tailCount = Math.max(1, maxLines - headCount);
    const omitted = lines.length - headCount - tailCount;
    result = [
      ...lines.slice(0, headCount),
      `... [truncated: ${omitted} lines omitted] ...`,
      ...lines.slice(lines.length - tailCount),
    ].join("\n");
    truncated = true;
  }

  if (Buffer.byteLength(result, "utf8") > maxBytes) {
    const buf = Buffer.from(result, "utf8");
    const headBudget = Math.floor(maxBytes * 0.35);
    const tailBudget = Math.max(0, maxBytes - headBudget - 64);

    // Step back from any split multi-byte UTF-8 character at head end
    let headEnd = Math.min(headBudget, buf.length);
    while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) {
      headEnd--;
    }
    if (headEnd > 0 && headEnd < buf.length && (buf[headEnd - 1] & 0x80) !== 0) {
      // Verify leading byte has all its continuation bytes before headEnd
      let lead = headEnd - 1;
      while (lead > 0 && (buf[lead] & 0xc0) === 0x80) lead--;
      const b0 = buf[lead];
      const seqLen = (b0 & 0xe0) === 0xc0 ? 2 : (b0 & 0xf0) === 0xe0 ? 3 : (b0 & 0xf8) === 0xf0 ? 4 : 1;
      if (lead + seqLen > headEnd) headEnd = lead;
    }

    // Step forward past any continuation bytes at tail start
    let tailStart = Math.max(headEnd, buf.length - tailBudget);
    while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) {
      tailStart++;
    }

    const omittedBytes = Math.max(0, tailStart - headEnd);
    const head = buf.subarray(0, headEnd).toString("utf8");
    const tail = buf.subarray(tailStart).toString("utf8");
    result = `${head}\n... [truncated: ${omittedBytes} bytes omitted] ...\n${tail}`;
    truncated = true;
  }

  return { text: result, truncated, totalLines };
}

function chooseBacktickFence(content: string): string {
  let maxRun = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "`".repeat(maxRun + 1);
}

export function buildTestFixPrompt(
  cmd: string,
  exitCode: number,
  cwd: string,
  rawOutput: string,
): string {
  const { text } = truncateCommandOutput(rawOutput);
  const fence = chooseBacktickFence(text);
  const body = text
    ? `${fence}\n${text}\n${fence}`
    : "(command produced no stdout/stderr output)";
  return [
    `The test command \`${cmd}\` failed in \`${cwd}\` with exit code ${exitCode}.`,
    "Please diagnose the failure and fix the root cause, then verify the fix.",
    "",
    "Output:",
    body,
  ].join("\n");
}

export function buildLintFixPrompt(
  cmd: string,
  exitCode: number,
  cwd: string,
  rawOutput: string,
): string {
  const { text } = truncateCommandOutput(rawOutput);
  const fence = chooseBacktickFence(text);
  const body = text
    ? `${fence}\n${text}\n${fence}`
    : "(command produced no stdout/stderr output)";
  return [
    `The lint/check command \`${cmd}\` failed in \`${cwd}\` with exit code ${exitCode}.`,
    "Please fix the reported diagnostics cleanly without suppressing real issues.",
    "",
    "Diagnostics:",
    body,
  ].join("\n");
}

function detectIsWsl(env: Record<string, string | undefined>, platform: NodeJS.Platform): boolean {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

function makeTempImagePath(tempDir: string, ext: string): string {
  const id = randomBytes(6).toString("hex");
  return join(tempDir, `omp-zsh-paste-${id}${ext}`);
}

export function readClipboard(opts: ReadClipboardOptions = {}): ClipboardResult {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const tempDir = opts.tempDir ?? tmpdir();
  const exec = opts.exec ?? defaultExec;
  const isWsl = opts.isWsl ?? detectIsWsl(env, platform);

  // 1. WSL (via Windows powershell.exe — reads image as base64 PNG to avoid path translation issues)
  if (isWsl) {
    const psImgScript =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$img = [System.Windows.Forms.Clipboard]::GetImage(); " +
      "if ($img -ne $null) { " +
      "$ms = New-Object System.IO.MemoryStream; " +
      "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); " +
      "[Convert]::ToBase64String($ms.ToArray()) " +
      "}";
    const imgRes = exec("powershell.exe", ["-NoProfile", "-Sta", "-Command", psImgScript]);
    if (imgRes.status === 0) {
      const b64 = imgRes.stdout.toString("utf8").replace(/\s+/g, "");
      if (b64.length > 0) {
        const bytes = Buffer.from(b64, "base64");
        if (bytes.length > 0) {
          const outPath = makeTempImagePath(tempDir, ".png");
          writeFileSync(outPath, bytes);
          return { kind: "image", path: outPath, mimeType: "image/png", bytes: bytes.length };
        }
      }
    }
    const txtRes = exec("powershell.exe", [
      "-NoProfile",
      "-Command",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
    ]);
    if (txtRes.status === 0) {
      const text = txtRes.stdout.toString("utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
      if (text.trim().length > 0) return { kind: "text", text };
      return { kind: "empty" };
    }
    // Fall through to Wayland/X11 if WSLg clipboard tools exist
  }

  // 2. macOS
  if (platform === "darwin") {
    const outPath = makeTempImagePath(tempDir, ".png");
    const pngRes = exec("pngpaste", [outPath]);
    if (pngRes.status === 0 && existsSync(outPath)) {
      const size = statSync(outPath).size;
      if (size > 0) {
        return { kind: "image", path: outPath, mimeType: "image/png", bytes: size };
      }
      try {
        unlinkSync(outPath);
      } catch {
        // ignore
      }
    }

    const osaScript = [
      `set outFile to POSIX file "${outPath.replace(/"/g, '\\"')}"`,
      "try",
      "  set imgData to the clipboard as «class PNGf»",
      "  set fh to open for access outFile with write permission",
      "  set eof of fh to 0",
      "  write imgData to fh",
      "  close access fh",
      '  return "OK"',
      "on error",
      "  try",
      "    close access outFile",
      "  end try",
      '  return ""',
      "end try",
    ];
    const osaArgs = osaScript.flatMap((line) => ["-e", line]);
    const osaRes = exec("osascript", osaArgs);
    if (
      osaRes.status === 0 &&
      osaRes.stdout.toString("utf8").trim() === "OK" &&
      existsSync(outPath)
    ) {
      const size = statSync(outPath).size;
      if (size > 0) {
        return { kind: "image", path: outPath, mimeType: "image/png", bytes: size };
      }
    }
    if (existsSync(outPath)) {
      try {
        unlinkSync(outPath);
      } catch {
        // ignore
      }
    }

    const txtRes = exec("pbpaste", []);
    if (txtRes.status === 0) {
      const text = txtRes.stdout.toString("utf8").replace(/\r\n/g, "\n");
      if (text.trim().length > 0) return { kind: "text", text };
      return { kind: "empty" };
    }
    return { kind: "empty", reason: "No macOS clipboard tool available (pbpaste)." };
  }

  // 3. Wayland (`wl-paste`)
  if (env.WAYLAND_DISPLAY) {
    const typesRes = exec("wl-paste", ["--list-types"]);
    if (typesRes.status === 0) {
      const available = new Set(
        typesRes.stdout
          .toString("utf8")
          .split(/\r?\n/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      for (const { mime, ext } of IMAGE_MIMES) {
        if (available.has(mime)) {
          const imgRes = exec("wl-paste", ["--type", mime]);
          if (imgRes.status === 0 && imgRes.stdout.length > 0) {
            const outPath = makeTempImagePath(tempDir, ext);
            writeFileSync(outPath, imgRes.stdout);
            return { kind: "image", path: outPath, mimeType: mime, bytes: imgRes.stdout.length };
          }
        }
      }
    }
    const txtRes = exec("wl-paste", ["--no-newline"]);
    if (txtRes.status === 0) {
      const text = txtRes.stdout.toString("utf8").replace(/\r\n/g, "\n");
      if (text.trim().length > 0) return { kind: "text", text };
      return { kind: "empty" };
    }
  }

  // 4. X11 (`xclip` / `xsel`)
  if (env.DISPLAY) {
    const targetsRes = exec("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]);
    if (targetsRes.status === 0) {
      const available = new Set(
        targetsRes.stdout
          .toString("utf8")
          .split(/\r?\n/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      for (const { mime, ext } of IMAGE_MIMES) {
        if (available.has(mime)) {
          const imgRes = exec("xclip", ["-selection", "clipboard", "-t", mime, "-o"]);
          if (imgRes.status === 0 && imgRes.stdout.length > 0) {
            const outPath = makeTempImagePath(tempDir, ext);
            writeFileSync(outPath, imgRes.stdout);
            return { kind: "image", path: outPath, mimeType: mime, bytes: imgRes.stdout.length };
          }
        }
      }
    }
    const xclipTxt = exec("xclip", ["-selection", "clipboard", "-o"]);
    if (xclipTxt.status === 0) {
      const text = xclipTxt.stdout.toString("utf8").replace(/\r\n/g, "\n");
      if (text.trim().length > 0) return { kind: "text", text };
      return { kind: "empty" };
    }
    const xselTxt = exec("xsel", ["--clipboard", "--output"]);
    if (xselTxt.status === 0) {
      const text = xselTxt.stdout.toString("utf8").replace(/\r\n/g, "\n");
      if (text.trim().length > 0) return { kind: "text", text };
      return { kind: "empty" };
    }
  }

  return {
    kind: "empty",
    reason:
      "Clipboard unavailable (need powershell.exe on WSL, wl-paste on Wayland, xclip/xsel on X11, or pbpaste/pngpaste on macOS).",
  };
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function buildPastePrompt(
  clip: Exclude<ClipboardResult, { kind: "empty" }>,
  userPrompt = "",
): { prompt: string; cleanupPath?: string; summary: string } {
  const trimmedPrompt = userPrompt.trim();
  if (clip.kind === "image") {
    const extUpper = clip.mimeType.replace(/^image\//, "").toUpperCase();
    const prompt = trimmedPrompt
      ? `@${clip.path} ${trimmedPrompt}`
      : `@${clip.path} Please inspect this pasted image.`;
    return {
      prompt,
      cleanupPath: clip.path,
      summary: `Pasted image (${formatBytes(clip.bytes)} ${extUpper})`,
    };
  }

  const lines = clip.text.split("\n").length;
  const chars = clip.text.length;
  const summary = `Pasted text (${lines} ${lines === 1 ? "line" : "lines"}, ${chars} chars)`;
  if (!trimmedPrompt) {
    return { prompt: clip.text, summary };
  }
  const fence = chooseBacktickFence(clip.text);
  const prompt = `${trimmedPrompt}\n\n${fence}\n${clip.text}\n${fence}`;
  return { prompt, summary };
}

function writeVars(stateFile: string, vars: Record<string, string>): void {
  const lines = Object.entries(vars).map(([k, v]) => `${k}=${shQuote(v)}`);
  writeFileSync(stateFile, `${lines.join("\n")}\n`, "utf8");
}

function main(argv: string[]): number {
  const sub = argv[0] || "";
  if (sub === "detect-test" || sub === "detect-lint") {
    let cwd = process.cwd();
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === "--cwd" && i + 1 < argv.length) {
        cwd = argv[++i];
      }
    }
    const detected = sub === "detect-test" ? detectTestCommand(cwd) : detectLintCommand(cwd);
    if (!detected) return 1;
    process.stdout.write(`${detected}\n`);
    return 0;
  }

  if (sub === "format-failure") {
    let kind: "test" | "lint" = "test";
    let cmd = "";
    let exitCode = 1;
    let cwd = process.cwd();
    let outputFile = "";
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--kind" && i + 1 < argv.length) {
        kind = argv[++i] === "lint" ? "lint" : "test";
      } else if (a === "--cmd" && i + 1 < argv.length) {
        cmd = argv[++i];
      } else if (a === "--exit" && i + 1 < argv.length) {
        exitCode = Number.parseInt(argv[++i], 10) || 1;
      } else if (a === "--cwd" && i + 1 < argv.length) {
        cwd = argv[++i];
      } else if (a === "--output-file" && i + 1 < argv.length) {
        outputFile = argv[++i];
      }
    }
    const rawOutput = outputFile && existsSync(outputFile) ? readFileSync(outputFile, "utf8") : "";
    const prompt =
      kind === "lint"
        ? buildLintFixPrompt(cmd, exitCode, cwd, rawOutput)
        : buildTestFixPrompt(cmd, exitCode, cwd, rawOutput);
    process.stdout.write(`${prompt}\n`);
    return 0;
  }

  if (sub === "paste") {
    let stateFile = "";
    const promptParts: string[] = [];
    let afterDash = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (afterDash) {
        promptParts.push(a);
      } else if (a === "--") {
        afterDash = true;
      } else if (a === "--state-file" && i + 1 < argv.length) {
        stateFile = argv[++i];
      } else {
        promptParts.push(a);
      }
    }

    const clip = readClipboard();
    if (clip.kind === "empty") {
      process.stderr.write(`${RED}${clip.reason || "Clipboard is empty."}${RESET}\n`);
      return 1;
    }
    const built = buildPastePrompt(clip, promptParts.join(" "));
    if (stateFile) {
      try {
        writeVars(stateFile, {
          OMP_ZSH_PASTE_PROMPT: built.prompt,
          OMP_ZSH_PASTE_CLEANUP: built.cleanupPath || "",
          OMP_ZSH_PASTE_SUMMARY: built.summary,
        });
      } catch (err) {
        if (built.cleanupPath && existsSync(built.cleanupPath)) {
          try {
            unlinkSync(built.cleanupPath);
          } catch {
            // ignore
          }
        }
        process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
        return 1;
      }
    } else {
      process.stdout.write(`${built.prompt}\n`);
    }
    return 0;
  }

  process.stderr.write(
    `${RED}Usage: local-cmd.ts <detect-test|detect-lint|format-failure|paste> [options]${RESET}\n`,
  );
  return 1;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
