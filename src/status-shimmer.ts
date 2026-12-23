const RESET = "\x1b[0m";
const DIM_GREY = "\x1b[2;38;5;245m";
const SWEEP = "\x1b[1;36m";

export const STATUS_SWEEP_STEPS = 14;

type Environment = Readonly<Record<string, string | undefined>>;

export function statusShimmerEnabled(env: Environment = process.env): boolean {
  return env.OMP_ZSH_STATUS_SHIMMER !== "off" && env.NO_COLOR === undefined && !env.REDUCE_MOTION && env.TERM !== "dumb";
}

export function isLiveWorkLabel(label: string): boolean {
  return !/^(?:retrying\b|waiting\b|approval\b|paused\b|pausing\b|completed\b|complete\b|done\b|failed\b|error\b|stale\b|detached\b|handed off\b|idle\b|stopped\b|cancelled\b)/i.test(label.trimStart());
}

/** Paints one cyan beam over a dim live-work label. `phase` never owns timing. */
export function paintWorkingLabel(label: string, phase: number, italic = false): string {
  const chars = Array.from(label);
  if (chars.length === 0) return label;
  const width = Math.min(3, chars.length);
  const travel = chars.length - width;
  const step = ((Math.trunc(phase) % STATUS_SWEEP_STEPS) + STATUS_SWEEP_STEPS) % STATUS_SWEEP_STEPS;
  const start = Math.round((travel * step) / (STATUS_SWEEP_STEPS - 1));
  const baseStyle = italic ? "\x1b[2;3;38;5;245m" : DIM_GREY;
  const sweepStyle = italic ? "\x1b[1;3;36m" : SWEEP;
  let output = baseStyle;
  let bright = false;
  for (let i = 0; i < chars.length; i++) {
    const nextBright = i >= start && i < start + width;
    if (nextBright !== bright) {
      output += nextBright ? sweepStyle : baseStyle;
      bright = nextBright;
    }
    output += chars[i]!;
  }
  return output + RESET;
}
