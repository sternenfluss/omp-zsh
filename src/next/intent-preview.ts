import { draftContext, reviewFrame, safeHint, type DraftReview } from "./intent-review.ts";

// omp 19.8.6's composer uses fourteen HSL stops over 1.8 s. Native and plugin
// spans keep opposite directions; shimmer uses one palette color as a beam.
const hues: Record<string, [number, number, number?, number?]> = {
  ultrathink: [0, 330], chillax: [180, 235, 62, 45], orchestrate: [150, 280],
  workflowz: [30, 150], jevify: [300, 420],
  ulw: [12, 64], ultrawork: [346, 396], "think-hard": [192, 238],
  "deep-think": [256, 302], megathink: [158, 203],
  goal: [44, 100], ralph: [308, 362], verify: [124, 176], boulder: [207, 262],
  plan: [182, 222], "ulw-plan": [225, 282], hyperplan: [282, 335],
  "ulw-execute": [386, 348], review: [98, 158], plugin: [350, 415],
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
export function paintDraft(review: DraftReview, mode: Display, phase: number, rgb: boolean, reviewing = false) {
  const ranges: string[] = [];
  let moving = false;
  if (mode === "off") return { ranges, moving };
  const step = ((Math.trunc(phase) % stops) + stops) % stops;
  for (const {from, to, tone, palette: name} of review.spans) {
    const plugin = tone === "plugin" || tone === "command";
    const warn = tone === "warn" || tone === "caution";
    const colors = palette(plugin && name && Object.hasOwn(hues, name) ? name : tone, rgb);
    const color = colors[0]!;
    const length = to - from;
    if (warn || tone === "possible" || moving || length > 32 || (!reviewing && review.action !== "send")) {
      ranges.push(`${from} ${to} ${warn ? "fg=yellow,underline" : `fg=${color},bold`}`);
      continue;
    }
    if (mode === "static") {
      ranges.push(`${from} ${to} fg=${color},bold`);
      continue;
    }
    if (mode === "shimmer") {
      const beam = Math.min(3, Math.max(1, Math.ceil(length / 6)));
      const travel = length - beam;
      const offset = Math.round((travel * step) / (stops - 1));
      const start = plugin ? offset : travel - offset;
      for (let i = 0; i < beam; i++) {
        ranges.push(`${from + start + i} ${from + start + i + 1} fg=${color},bold`);
      }
      moving = true;
      continue;
    }
    const gradientStep = plugin ? -step : step;
    for (let i = 0; i < length; i++) {
      const index = (Math.floor(stops * i / length) + gradientStep + stops) % stops;
      ranges.push(`${from + i} ${from + i + 1} fg=${colors[index]},bold`);
    }
    moving = true;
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
  let frame = 0;
  let lastInputAt = 0;
  let revision = "";
  let label = "";
  let reviewing = false;
  let review: DraftReview = { action: "send", hint: "", spans: [] };
  const tick = () => {
    const { ranges, moving } = paintDraft(review, mode, frame, rgb, reviewing);
    process.stdout.write(`${revision}|${label}|${ranges.join(";")}\n`);
    return moving;
  };
  function draw(packet: string) {
    const fields = packet.split("\x1f");
    revision = fields.shift() ?? "";
    reviewing = fields.shift() === "review";
    review = reviewFrame(fields.map(decodeURIComponent), ctx);
    label = safeHint(review.hint).replaceAll("|", " ");
    if (!clock) frame = 0;
    lastInputAt = performance.now();
    if (!tick()) {
      clearInterval(clock);
      clock = undefined;
      frame = 0;
      return;
    }
    if (!clock) {
      clock = setInterval(() => {
        const next = (frame + 1) % stops;
        if (next === 0 && performance.now() - lastInputAt >= 250) {
          clearInterval(clock);
          clock = undefined;
          return;
        }
        frame = next;
        if (!tick()) {
          clearInterval(clock);
          clock = undefined;
          frame = 0;
        }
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
