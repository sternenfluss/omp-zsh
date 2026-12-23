import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

export function wantsLocalHandoff(args: string[]): boolean {
  if (!args.some(arg => arg === "--local" || arg.startsWith("--local="))) return false;
  if (args.length !== 1 || args[0] !== "--local") {
    throw new Error("Usage: :handoff --local (no focus or other arguments)");
  }
  return true;
}

// A resident process can outlive an upgrade of the executable on disk.
// Record its identity at launch, but run --version only for a local save.
export function captureOmpRuntime(bin = "omp", cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const path = Bun.which(bin, { cwd, path: env.PATH });
  const file = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
  return { path, file, cwd, env };
}

export type OmpRuntime = ReturnType<typeof captureOmpRuntime>;

/** RPC v2 predates local handoff. Older versions ignore `local` and compact instead. */
export async function requireLocalHandoff(runtime: OmpRuntime): Promise<string> {
  const { path, file, cwd, env } = runtime;
  const unsupported = "Local handoff requires a verifiable OMP version >= 19.8.3. No model-backed handoff was requested.";
  if (!path || !file) throw new Error(unsupported);
  const output = await run(path, ["--version"], { cwd, env, timeout: 3000, encoding: "utf8" })
    .then(({ stdout, stderr }) => stdout.trim() || stderr.trim(), () => "");
  const version = output.match(/^(?:omp[ /])?v?(\d+\.\d+\.\d+)(?:\+[\w.-]+)?$/)?.[1];
  if (!version || !Bun.semver.satisfies(version, ">=19.8.3")) throw new Error(unsupported);
  const current = statSync(path, { throwIfNoEntry: false });
  if (!current || current.dev !== file.dev || current.ino !== file.ino || current.size !== file.size || current.ctimeMs !== file.ctimeMs) {
    throw new Error("OMP changed since launch. Restart the daemon before saving a local handoff.");
  }
  return path;
}

export function localHandoffPath(response: { success?: unknown; error?: unknown; data?: unknown }): string {
  if (response.success !== true) throw new Error(String(response.error || "Local handoff failed."));
  const data = response.data;
  if (data === null) throw new Error("No recorded task in this session. No local handoff saved.");
  const path = data && typeof data === "object" && "savedPath" in data ? data.savedPath : undefined;
  if (typeof path !== "string" || !path.trim()) throw new Error("OMP returned no local handoff path.");
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Local handoff file not found: ${path}`);
  return path;
}
