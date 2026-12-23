import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stripAnsiAndControls } from "../scrollback.ts";
import { isInsideTmux } from "../../tmux/layout.ts";

interface Stream {
  server: Server;
  client?: Socket;
  waiting: string;
}

// Only the viewer's executable and the private socket path enter the terminal
// creation command. Model output is terminal data, never tmux/cmux keystrokes.
export class TeamPanes {
  readonly warnings: string[] = [];
  private dir?: string;
  private seq = 0;
  private readonly streams = new Map<string, Stream>();

  constructor(
    private mode: "tmux" | "cmux" | undefined,
    private readonly runId: string,
    private readonly env: Record<string, string | undefined>,
  ) {
    if (mode && (!Bun.which(mode, { PATH: env.PATH }) ||
        (mode === "tmux" ? !isInsideTmux(env) : !env.CMUX_SURFACE_ID))) {
      this.warnings.push(`${mode} panes unavailable in this terminal; use :team status.`);
      this.mode = undefined;
    }
  }

  open(name: string, cwd: string): void {
    if (!this.mode || this.streams.has(name)) return;
    try {
      this.dir ??= mkdtempSync(join(tmpdir(), "omp-team-"));
      const socket = join(this.dir, String(++this.seq));
      const stream: Stream = { server: createServer(), waiting: "" };
      this.streams.set(name, stream);
      const fail = () => {
        this.warnings.push(`Cannot open ${this.mode} pane for ${name}; use :team status.`);
        this.close(name);
      };
      stream.server.once("error", fail);
      stream.server.on("connection", client => {
        if (stream.client) return client.destroy();
        stream.client = client;
        client.on("error", () => client.destroy());
        client.once("close", () => this.close(name));
        client.write(stream.waiting);
        stream.waiting = "";
      });
      stream.server.listen(socket);
      this.write(name, `[${this.runId}] ${name} · ${cwd}\n`);
      const cmd = [process.execPath, import.meta.path, socket];
      const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
      const args = this.mode === "tmux"
        ? ["split-window", "-d", this.seq % 2 ? "-h" : "-v", "-t", this.env.TMUX_PANE!, "-c", cwd, "--", ...cmd]
        : ["new-split", this.seq % 2 ? "right" : "down", "--surface", this.env.CMUX_SURFACE_ID!,
          "--focus", "false", "--command", `exec ${cmd.map(quote).join(" ")}`];
      const result = spawnSync(this.mode, args, { env: this.env, stdio: "ignore", timeout: 2000 });
      if (result.status !== 0) fail();
    } catch (error) {
      this.close(name);
      this.warnings.push(`Could not open ${name}: ${(error as Error).message}`);
    }
  }

  write(name: string, text: string): void {
    const stream = this.streams.get(name);
    if (!stream) return;
    const clean = stripAnsiAndControls(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
    if (!stream.client) stream.waiting = (stream.waiting + clean).slice(-16_384);
    else if (stream.client.writableLength < 65_536) stream.client.write(clean);
  }

  close(name?: string): void {
    if (name === undefined) {
      for (const id of this.streams.keys()) this.close(id);
      return;
    }
    const stream = this.streams.get(name);
    if (!stream) return;
    this.streams.delete(name);
    // EOF exits the exact viewer. Never close a pane by a possibly reused ID.
    stream.client?.end();
    const dir = this.dir!;
    if (!this.streams.size) this.dir = undefined;
    stream.server.close(() => {
      if (this.dir !== dir) {
        try { rmdirSync(dir); } catch { /* another viewer may still be closing */ }
      }
    });
  }
}

if (import.meta.main) {
  const socket = createConnection(process.argv[2]!);
  socket.pipe(process.stdout, { end: false });
  socket.on("error", () => { process.exitCode = 1; });
}
