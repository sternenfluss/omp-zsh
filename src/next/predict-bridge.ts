import { DaemonConnection } from "../daemon/client.ts";
import { eligibleDraft, predictWord, WORD_TIMEOUT_MS } from "./predictions.ts";

async function openWords() {
  const { openWordSession } = await import("../rpc-cmd.ts");
  return openWordSession();
}

// Line-local raw PTY. Its records use tabs and newlines; the editor admits
// neither in a draft, and daemon output must be safe to display literally.
function edit(connection?: DaemonConnection) {
  const context = { type: "predict" as const, sessionId: process.env.OMP_ZSH_SESSION_ID || undefined, cwd: process.env.PWD || process.cwd() };
  let current = "";
  let words: ReturnType<typeof openWords> | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let offer: { text: string; suggestion: string; shown: boolean } | undefined;

  async function feedback(accepted: boolean) {
    const word = offer;
    offer = undefined;
    if (!word?.shown) return;
    const { text, suggestion } = word;
    if (words) {
      const rpc = await words;
      await predictWord(rpc.request, text, { suggestion, accepted });
    } else {
      await connection?.request({ ...context, kind: "feedback", text, suggestion, accepted }, 500);
    }
  }

  async function predict(revision: string, kind: "word" | "intent", text: string) {
    let suffix: unknown;
    if (connection && (kind === "intent" || !words)) {
      const response = await connection.request({ ...context, kind, text }, kind === "intent" ? 5000 : WORD_TIMEOUT_MS + 500);
      if (!response.ok || current !== revision) return;
      if (!response.data?.unavailable) suffix = response.data?.suffix;
    }
    if (kind === "word" && suffix === undefined && eligibleDraft(text)) {
      // One worker per cold line, reused for every prefix and its feedback.
      const rpc = await (words ??= openWords());
      if (current !== revision || stopping) return;
      suffix = await predictWord(rpc.request, text);
    }
    if (current !== revision || stopping) return;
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
      else void feedback(true).catch(() => {});
      return;
    }
    clearTimeout(debounce);
    current = revision;
    void feedback(false).catch(() => {});
    if (kind === "intent") debounce = setTimeout(() => void predict(revision, kind, text).catch(() => {}), 300);
    else if (kind === "word") void predict(revision, kind, text).catch(() => {});
  }

  // A line may end via Enter or an interrupt, without another redraw.
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(debounce);
    await feedback(false).catch(() => {});
    if (words) await words.then(rpc => rpc.close()).catch(() => {});
    process.exit(0);
  }
  process.on("SIGHUP", stop);
  let retired = false;
  connection?.onFrame(frame => {
    if (frame.type === "prediction_pending" && !retired) process.stdout.write("predicting\n");
    if (frame.type === "daemon_shutdown") connection = undefined;
    if (!retired && (frame.type === "prediction_clear" || frame.type === "daemon_shutdown")) {
      retired = true;
      process.stdout.write("choices\n");
    }
  });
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
  // One lookup per line. Match locally as the user types, even if the side
  // turn is slow; don't hold up native word completions waiting for it.
  if (connection && context.sessionId && process.env.OMP_ZSH_PREDICT_NEXT !== "0") {
    void connection.request({ ...context, kind: "next", text: "" }, 0).then(response => {
      const choices = response.ok && response.data?.choices;
      if (retired) return;
      // Always settle the indicator, including abstention and rejected drafts.
      const valid = Array.isArray(choices) && choices.length &&
        choices.every(s => typeof s === "string" && s.length <= 500 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s));
      process.stdout.write(valid ? `choices\t${choices.join("\t")}\n` : "choices\n");
    }).catch(() => {
      if (!retired) process.stdout.write("choices\n");
    });
  }
}

if (import.meta.main) {
  const socket = process.argv[2]!;
  const connection = socket ? await DaemonConnection.connect(socket, 500).catch(() => undefined) : undefined;
  edit(connection);
}
