import { draftContext, reviewFrame, safeHint, type DraftReview } from "./intent-review.ts";

// omp 19.8.6's composer uses fourteen HSL stops over 1.8 s. A positive
// phase moves the wave left. Plugin commands use a warm, reversed sweep.
const hues: Record<string, [number, number, number?, number?]> = {
  ultrathink: [0, 330], chillax: [180, 235, 62, 45], orchestrate: [150, 280],
  workflowz: [30, 150], jevify: [300, 420], plugin: [350, 415],
};
const stops = 14;
const colors = new Map<string, string[]>();
function palette(name: string, rgb: boolean) {
  const key = name + rgb;
  let entries = colors.get(key);
  if (!entries) {
    const [a, b, lo = 62, hi = 62] = hues[name] ?? hues.plugin!;
    entries = Array.from({ length: stops }, (_, i) => {
      const t = i / stops;
      const css = `hsl(${Math.round((a + t * (b - a)) % 360)}, 90%, ${Math.round(lo + t * (hi - lo))}%)`;
      if (rgb) return Bun.color(css, "hex")!;
      const [red, green, blue] = Bun.color(css, "[rgb]")!;
      return String(16 + 36 * Math.round(red / 51) + 6 * Math.round(green / 51) + Math.round(blue / 51));
    });
    colors.set(key, entries);
  }
  return entries;
}

type Display = "off" | "static" | "gradient" | "shimmer";
export function paintDraft(review: DraftReview, mode: Display, phase: number, rgb: boolean) {
  const ranges: string[] = [];
  let moving = false;
  if (mode === "off") return { ranges, moving };
  for (const {from, to, tone} of review.spans) {
    const plugin = tone === "plugin" || tone === "command";
    const warn = tone === "warn" || tone === "caution";
    if (warn || tone === "possible" || mode === "static" || moving || review.action !== "send" || to - from > 32) {
      ranges.push(`${from} ${to} ${warn ? "fg=yellow,underline" : plugin ? "fg=magenta,bold" : "fg=cyan,bold"}`);
      continue;
    }
    const colors = palette(plugin ? "plugin" : tone, rgb);
    const step = mode === "shimmer" ? (plugin ? -phase : phase) : 0;
    for (let i = 0; i < to - from; i++) {
      const index = (Math.floor(stops * i / (to - from)) + step + stops) % stops;
      ranges.push(`${from + i} ${from + i + 1} fg=${colors[index]},bold`);
    }
    moving = mode === "shimmer";
  }
  return { ranges, moving };
}

// A single nonblocking PTY for this draft. Never execute commands from the
// buffer or rerun registry/config discovery on edit or on an animation tick.
if (import.meta.main) {
  const mode = process.argv[2] as Display;
  const rgb = /truecolor|24bit/i.test(process.env.COLORTERM ?? "");
  const ctx = draftContext();
  let clock: ReturnType<typeof setInterval> | undefined;
  let line = "";
  function draw(packet: string) {
    clearInterval(clock);
    const fields = packet.split("\x1f");
    const revision = fields.shift();
    const review = reviewFrame(fields.map(decodeURIComponent), ctx);
    const label = safeHint(review.hint).replaceAll("|", " ");
    const tick = (phase: number) => {
      const { ranges, moving } = paintDraft(review, mode, phase, rgb);
      process.stdout.write(`${revision}|${label}|${ranges.join(";")}\n`);
      return moving;
    };
    if (tick(0)) {
      let frame = 0;
      clock = setInterval(() => {
        tick(++frame % stops);
        if (frame === stops) clearInterval(clock);
      }, 1800 / stops);
    }
  }
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    line += chunk;
    const end = line.lastIndexOf("\n");
    if (end === -1) return;
    const latest = line.slice(line.lastIndexOf("\n", end - 1) + 1, end);
    line = line.slice(end + 1);
    draw(latest);
  });
  process.stdout.write("ready\n");
}
