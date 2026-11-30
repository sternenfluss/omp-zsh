#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { extractCopyItems } from "./session.ts";

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";

export type ExecResult = {
  status: number | null;
  stdout: Buffer;
};

export type ExecFn = (cmd: string, args: string[]) => ExecResult;

export type ClipboardResult =
  | { kind: "image"; path: string; mimeType: string; bytes: number }
  | { kind: "files"; paths: string[] }
  | { kind: "text"; text: string }
  | { kind: "empty"; reason?: string };

export interface ReadClipboardOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  tempDir?: string;
  exec?: ExecFn;
  isWsl?: boolean;
  imageOnly?: boolean;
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

export function windowsPathToWslPath(p: string): string {
  const trimmed = p.trim();
  const match = trimmed.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!match) return trimmed;
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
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
  const imageOnly = Boolean(opts.imageOnly);

  // 1. WSL (via Windows powershell.exe — reads image as base64 PNG, or FileDropList from Explorer Ctrl+C)
  if (isWsl) {
    const psImgScript =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      "$img = [System.Windows.Forms.Clipboard]::GetImage(); " +
      "if ($img -ne $null) { " +
      "$ms = New-Object System.IO.MemoryStream; " +
      "$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); " +
      "[Convert]::ToBase64String($ms.ToArray()) " +
      "} elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { " +
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      "Write-Output 'OMP_ZSH_FILE_DROP'; " +
      "[System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { Write-Output $_ } " +
      "}";
    const imgRes = exec("powershell.exe", ["-NoProfile", "-Sta", "-Command", psImgScript]);
    if (imgRes.status === 0) {
      const rawOut = imgRes.stdout.toString("utf8");
      if (rawOut.startsWith("OMP_ZSH_FILE_DROP")) {
        const files = rawOut
          .split(/\r?\n/)
          .slice(1)
          .map((s) => windowsPathToWslPath(s))
          .filter((s) => s.length > 0);
        if (files.length > 0) {
          return { kind: "files", paths: files };
        }
      } else {
        const b64 = rawOut.replace(/\s+/g, "");
        if (b64.length > 0) {
          const bytes = Buffer.from(b64, "base64");
          if (bytes.length > 0) {
            const outPath = makeTempImagePath(tempDir, ".png");
            writeFileSync(outPath, bytes);
            return { kind: "image", path: outPath, mimeType: "image/png", bytes: bytes.length };
          }
        }
      }
    }
    if (imageOnly) return { kind: "empty", reason: "No image or file in clipboard." };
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
    if (imageOnly) return { kind: "empty", reason: "No image in clipboard." };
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
    if (imageOnly) return { kind: "empty", reason: "No image in clipboard." };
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
    if (imageOnly) return { kind: "empty", reason: "No image in clipboard." };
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

function formatAtPath(filePath: string): string {
  return /\s/.test(filePath) ? `@"${filePath}"` : `@${filePath}`;
}

export function formatInlineClipboardInsert(clip: ClipboardResult): {
  kind: ClipboardResult["kind"];
  insert: string;
  cleanupPath?: string;
  summary: string;
} {
  if (clip.kind === "image") {
    const extUpper = clip.mimeType.replace(/^image\//, "").toUpperCase();
    return {
      kind: "image",
      insert: `${formatAtPath(clip.path)} `,
      cleanupPath: clip.path,
      summary: `image (${formatBytes(clip.bytes)} ${extUpper})`,
    };
  }
  if (clip.kind === "files") {
    const refs = clip.paths.map(formatAtPath).join(" ");
    return {
      kind: "files",
      insert: `${refs} `,
      summary: `${clip.paths.length} ${clip.paths.length === 1 ? "file" : "files"}`,
    };
  }
  if (clip.kind === "text") {
    return {
      kind: "text",
      insert: clip.text,
      summary: `text (${clip.text.length} chars)`,
    };
  }
  return {
    kind: "empty",
    insert: "",
    summary: clip.reason || "Clipboard is empty.",
  };
}

export function buildPastePrompt(
  clip: Exclude<ClipboardResult, { kind: "empty" }>,
  userPrompt = "",
): { prompt: string; cleanupPath?: string; summary: string } {
  const trimmedPrompt = userPrompt.trim();
  if (clip.kind === "image") {
    const extUpper = clip.mimeType.replace(/^image\//, "").toUpperCase();
    const prompt = trimmedPrompt
      ? `${formatAtPath(clip.path)} ${trimmedPrompt}`
      : `${formatAtPath(clip.path)} Please inspect this pasted image.`;
    return {
      prompt,
      cleanupPath: clip.path,
      summary: `Pasted image (${formatBytes(clip.bytes)} ${extUpper})`,
    };
  }
  if (clip.kind === "files") {
    const refs = clip.paths.map(formatAtPath).join(" ");
    const prompt = trimmedPrompt ? `${refs} ${trimmedPrompt}` : `${refs} Please inspect the attached files.`;
    return {
      prompt,
      summary: `Pasted ${clip.paths.length} ${clip.paths.length === 1 ? "file" : "files"}`,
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

export interface SessionArtifact {
  name: string;
  relPath: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

export function getSessionArtifactsDir(sessionFile: string): string {
  return sessionFile.replace(/\.jsonl$/i, "");
}

export function listSessionArtifacts(sessionFile: string, includeHidden = false): SessionArtifact[] {
  const artifacts: SessionArtifact[] = [];
  const root = resolve(getSessionArtifactsDir(sessionFile));

  function walk(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      if (!includeHidden && entry.name.startsWith(".")) continue;
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile()) {
        const stat = statSync(absPath, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const relPath = relative(root, absPath);
        artifacts.push({
          name: entry.name,
          relPath: sep === "/" ? relPath : relPath.replaceAll(sep, "/"),
          absPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }

  walk(root);
  return artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
}

function artifactQuery(query: string): string {
  return query.replace(/^local:\/\//i, "");
}

function namesHiddenArtifact(query: string): boolean {
  let path = artifactQuery(query);
  while (path) {
    const name = basename(path);
    if (name.startsWith(".") && name !== "." && name !== "..") return true;
    const parent = dirname(path);
    if (parent === path || parent === ".") break;
    path = parent;
  }
  return false;
}

export function resolveArtifactChoice(
  artifacts: SessionArtifact[],
  query = "",
): { artifact?: SessionArtifact; matches?: SessionArtifact[]; error?: string } {
  if (!query) return { matches: artifacts };
  const name = artifactQuery(query);
  const exactPath = artifacts.find((artifact) => artifact.relPath === name);
  if (exactPath) return { artifact: exactPath };

  const needle = name.toLowerCase();
  let matches = artifacts.filter((artifact) => artifact.name === name);
  if (matches.length === 0 && needle) {
    matches = artifacts.filter((artifact) => artifact.relPath.toLowerCase().includes(needle));
  }
  if (matches.length === 1) return { artifact: matches[0] };
  if (matches.length > 1) return { matches };
  return { error: `No session artifact matches ${JSON.stringify(query)}.` };
}

function formatArtifact(artifact: SessionArtifact, now: number): string {
  const seconds = Math.max(0, Math.floor((now - artifact.mtimeMs) / 1000));
  const age = seconds < 60 ? `${seconds}s`
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m`
    : seconds < 86400 ? `${Math.floor(seconds / 3600)}h`
    : `${Math.floor(seconds / 86400)}d`;
  const path = /[\x00-\x1f\x7f]/.test(artifact.relPath) ? JSON.stringify(artifact.relPath) : artifact.relPath;
  return `${path}  ${formatBytes(artifact.size)}  ${age} ago`;
}

function pickWithFzf(fzf: string, rows: string[], args: string[], query: string): string | null {
  const result = spawnSync(fzf, [
    "--read0",
    "--print0",
    "--no-multi",
    "--layout=reverse",
    "--height=70%",
    "--border=rounded",
    ...args,
    ...(query ? [`--query=${query}`] : []),
  ], {
    input: `${rows.join("\0")}\0`,
    stdio: ["pipe", "pipe", "inherit"],
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status === 130 || result.status === 1 || result.signal === "SIGINT") return null;
  if (result.status !== 0) throw new Error(`fzf exited with ${result.signal ?? result.status}.`);
  return result.stdout.split("\0", 1)[0] || null;
}

function pickArtifactWithFzf(fzf: string, artifacts: SessionArtifact[], query: string): string | null {
  const now = Date.now();
  let delimiter = "\t";
  while (artifacts.some(({ absPath }) => absPath.includes(delimiter))) delimiter = `\x1f${delimiter}`;
  const rows = artifacts.map((artifact) => `${artifact.absPath}${delimiter}${formatArtifact(artifact, now)}`);
  const bat = Bun.which("bat") ?? Bun.which("batcat");
  const preview = bat
    ? `${shQuote(bat)} --color=always --style=numbers --line-range=:120 -- {1}`
    : "head -c 16384 -- {1}";
  const selected = pickWithFzf(fzf, rows, [
    `--delimiter=${delimiter}`,
    "--with-nth=2",
    "--prompt=local> ",
    "--header=Enter: edit artifact  ·  Esc: cancel",
    `--preview=${preview}`,
    "--preview-window=right:55%:wrap",
  ], artifactQuery(query));
  return selected === null ? null : selected.slice(0, selected.lastIndexOf(delimiter));
}

interface BrowserLaunchOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  isWsl?: boolean;
  hasCmd?: (name: string) => boolean;
}

export function buildBrowserLaunchCommand(
  url: string,
  opts: BrowserLaunchOptions = {},
): { cmd: string; args: string[] } | null {
  const platform = opts.platform ?? process.platform;
  const hasCmd = opts.hasCmd ?? ((name: string) => Bun.which(name) !== null);
  if (opts.isWsl ?? detectIsWsl(opts.env ?? process.env, platform)) {
    if (hasCmd("wslview")) return { cmd: "wslview", args: [url] };
    if (hasCmd("powershell.exe")) {
      return { cmd: "powershell.exe", args: ["-NoProfile", "-Command", "Start-Process", url] };
    }
    if (hasCmd("cmd.exe")) return { cmd: "cmd.exe", args: ["/c", "start", "", url] };
  } else if (platform === "darwin") {
    return { cmd: "open", args: [url] };
  } else if (platform === "linux") {
    if (hasCmd("xdg-open")) return { cmd: "xdg-open", args: [url] };
    if (hasCmd("gio")) return { cmd: "gio", args: ["open", url] };
    if (hasCmd("sensible-browser")) return { cmd: "sensible-browser", args: [url] };
  } else if (platform === "win32") {
    return { cmd: "cmd.exe", args: ["/c", "start", "", url] };
  }
  return null;
}

interface SessionUrl {
  url: string;
  label: string;
}

export function extractSessionUrls(sessionFile: string): SessionUrl[] {
  // extractCopyItems already deduplicates by URL in newest-first order.
  return extractCopyItems(sessionFile, "link").map(({ value, label }) => ({ url: value, label }));
}

export function resolveBrowseUrl(
  urls: SessionUrl[],
  query = "",
): { url?: string; matches?: SessionUrl[]; error?: string } {
  if (/^https?:\/\//i.test(query)) return { url: query };
  if (!query) {
    if (!urls.length) return { error: "No links found in current session." };
    return urls.length === 1 ? { url: urls[0].url } : { matches: urls };
  }
  if (/^\d+$/.test(query)) {
    const match = urls[Number(query) - 1];
    if (match) return { url: match.url };
  }
  const needle = query.toLowerCase();
  const matches = urls.filter(({ url, label }) => (
    url.toLowerCase().includes(needle) || label.toLowerCase().includes(needle)
  ));
  if (matches.length === 1) return { url: matches[0].url };
  if (matches.length > 1) return { matches };
  return { error: `No session link matches ${JSON.stringify(query)}.` };
}

function pickUrlWithFzf(fzf: string, urls: SessionUrl[], query: string): string | null {
  const rows = urls.map(({ url }, index) => `${index + 1}. ${url}`);
  const selected = pickWithFzf(fzf, rows, [
    "--prompt=browse> ",
    "--header=Enter: open in browser  ·  Esc: cancel",
  ], query);
  return selected === null ? null : selected.slice(selected.indexOf(" ") + 1);
}

async function launchBrowser(url: string): Promise<void> {
  const launch = buildBrowserLaunchCommand(url);
  if (!launch) throw new Error("No browser launcher is available.");

  let { args } = launch;
  let env: NodeJS.ProcessEnv | undefined;
  const isCmd = launch.cmd === "cmd.exe";
  // Both Windows launchers evaluate commands. Keep the URL out of their command syntax.
  if (isCmd) {
    const key = "OMP_ZSH_BROWSER_URL";
    env = { ...process.env, [key]: url.replaceAll('"', "%22") };
    if (process.platform !== "win32") {
      env.WSLENV = [env.WSLENV, `${key}/w`].filter(Boolean).join(":");
    }
    args = ["/d", "/v:on", "/c", "start", '""', `"!${key}!"`];
  } else if (launch.cmd === "powershell.exe") {
    const encodedUrl = Buffer.from(url).toString("base64");
    const script = `Start-Process -FilePath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedUrl}')))`;
    args = ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  }

  const child = spawn(launch.cmd, args, {
    env,
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: isCmd,
    windowsHide: true,
  });
  await once(child, "spawn");
  child.unref();
}

function cmdLocal(sessionFile: string, query: string): number {
  const artifacts = listSessionArtifacts(sessionFile, namesHiddenArtifact(query));
  if (!artifacts.length) {
    process.stderr.write(`${DIM}No artifacts found in current session.${RESET}\n`);
    return 1;
  }
  const choice = resolveArtifactChoice(artifacts, query);
  if (choice.artifact) {
    process.stdout.write(`${choice.artifact.absPath}\n`);
    return 0;
  }
  const fzf = process.stderr.isTTY ? Bun.which("fzf") : null;
  if (choice.matches && fzf) {
    const path = pickArtifactWithFzf(fzf, choice.matches, query);
    if (path) process.stdout.write(`${path}\n`);
    return 0;
  }
  if (!query && artifacts.length === 1) {
    process.stdout.write(`${artifacts[0].absPath}\n`);
    return 0;
  }
  if (choice.error) process.stderr.write(`${choice.error}\n`);
  const now = Date.now();
  for (const artifact of choice.matches ?? artifacts) {
    process.stderr.write(`  ${formatArtifact(artifact, now)}\n`);
  }
  return 1;
}

async function cmdBrowse(sessionFile: string, query: string): Promise<number> {
  const urls = /^https?:\/\//i.test(query) ? [] : extractSessionUrls(sessionFile);
  const choice = resolveBrowseUrl(urls, query);
  let url = choice.url;
  if (choice.matches) {
    const fzf = process.stderr.isTTY ? Bun.which("fzf") : null;
    if (fzf) {
      url = pickUrlWithFzf(fzf, choice.matches, query) ?? undefined;
      if (!url) return 0;
    } else if (!query) {
      url = choice.matches[0].url;
    } else {
      process.stderr.write(`Multiple session links match ${JSON.stringify(query)}:\n`);
      for (const match of choice.matches) {
        process.stderr.write(`  ${urls.indexOf(match) + 1}. ${match.url}\n`);
      }
      return 1;
    }
  }
  if (!url) {
    process.stderr.write(`${DIM}${choice.error}${RESET}\n`);
    return 1;
  }
  await launchBrowser(url);
  process.stdout.write(`Opened ${url}\n`);
  return 0;
}

async function cmdSessionLocal(sub: "local" | "browse", argv: string[]): Promise<number> {
  let sessionFile = "";
  let query = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--session-file" && i + 1 < argv.length) {
      sessionFile = argv[++i];
    } else if (argv[i] === "--") {
      query = argv.slice(i + 1).join(" ");
      break;
    } else {
      process.stderr.write(`Usage: local-cmd.ts ${sub} --session-file <path> [-- <query>]\n`);
      return 1;
    }
  }
  if (!sessionFile) {
    process.stderr.write("No active session.\n");
    return 1;
  }
  try {
    return sub === "local" ? cmdLocal(sessionFile, query) : await cmdBrowse(sessionFile, query);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function main(argv: string[]): number | Promise<number> {
  const sub = argv[0] || "";
  if (sub === "local" || sub === "browse") return cmdSessionLocal(sub, argv.slice(1));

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

  if (sub === "paste-inline") {
    let stateFile = "";
    let imageOnly = false;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--state-file" && i + 1 < argv.length) {
        stateFile = argv[++i];
      } else if (a === "--image-only") {
        imageOnly = true;
      }
    }
    const clip = readClipboard({ imageOnly });
    const res = formatInlineClipboardInsert(clip);
    if (stateFile) {
      writeVars(stateFile, {
        OMP_ZSH_CLIP_KIND: res.kind,
        OMP_ZSH_CLIP_INSERT: res.insert,
        OMP_ZSH_CLIP_CLEANUP: res.cleanupPath || "",
        OMP_ZSH_CLIP_SUMMARY: res.summary,
      });
    } else if (res.insert) {
      process.stdout.write(res.insert);
    }
    return res.kind === "empty" ? 1 : 0;
  }

  process.stderr.write(
    `${RED}Usage: local-cmd.ts <detect-test|detect-lint|format-failure|paste|paste-inline|local|browse> [options]${RESET}\n`,
  );
  return 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
