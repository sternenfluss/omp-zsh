import { DaemonConnection } from "../daemon/client.ts";

// Line-local raw PTY. Its records use tabs and newlines; the editor admits
// neither in a draft, and daemon output must be safe to display literally.
function edit(connection: DaemonConnection) {
  const context = { type: "predict" as const, sessionId: process.env.OMP_ZSH_SESSION_ID || undefined, cwd: process.env.PWD || process.cwd() };
  let current = "";
  let debounce: NodeJS.Timeout | undefined;
  let offer: { text: string; suggestion: string; shown: boolean } | undefined;

  function feedback(accepted: boolean) {
    const word = offer;
    offer = undefined;
    if (!word?.shown) return;
    return connection.request({ ...context, kind: "feedback", text: word.text, suggestion: word.suggestion, accepted }, 250)
      .catch(() => {}); // Feedback is advisory, even on a closing socket.
  }

  async function predict(revision: string, kind: "word" | "next" | "intent", text: string) {
    const timeout = kind === "intent" ? 5000 : kind === "next" ? 12500 : 1500;
    const response = await connection.request({ ...context, kind, text }, timeout).catch(() => undefined);
    if (current !== revision || !response?.ok) return;
    const suffix = response.data?.suffix;
    if (typeof suffix !== "string" || !suffix.trim() || suffix.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(suffix)) return;
    if (kind === "intent" && suffix !== ": ") return;
    if (kind === "word") offer = { text, suggestion: suffix, shown: false };
    process.stdout.write(`${revision}\t${suffix}\n`);
  }

  function receive(line: string) {
    const [revision, kind, text = ""] = line.split("\t");
    if (!revision) return;
    if (kind === "shown" || kind === "accepted") {
      if (revision !== current || !offer) return;
      if (kind === "shown") offer.shown = true;
      else void feedback(true);
      return;
    }
    clearTimeout(debounce);
    current = revision;
    void feedback(false);
    if (kind === "intent") debounce = setTimeout(() => void predict(revision, kind, text), 300);
    else if (kind === "word" || kind === "next") void predict(revision, kind, text);
  }

  // A line may end via Enter or an interrupt, without another redraw.
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(debounce);
    await feedback(false);
    process.exit(0);
  }
  process.on("SIGHUP", stop);
  connection.onFrame(frame => { if (frame.type === "daemon_shutdown") process.exit(0); });
  process.stdin.on("end", stop).on("error", stop);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  let pending = "";
  process.stdin.on("data", (chunk: string) => {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) >= 0) {
      receive(pending.slice(0, end));
      pending = pending.slice(end + 1);
    }
  });
  process.stdout.write("ready\n");
}

if (import.meta.main) {
  const socket = process.argv[2]!;
  const connection = await DaemonConnection.connect(socket, 500).catch(() => undefined);
  if (connection) edit(connection);
}
