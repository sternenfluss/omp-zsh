import { describe, expect, test } from "bun:test";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled } from "../src/status-shimmer.ts";

const stripAnsi = (value: string) => value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

describe("live working status shimmer", () => {
  test("respects color, motion and terminal settings", () => {
    expect(statusShimmerEnabled({})).toBe(true);
    expect(statusShimmerEnabled({ OMP_ZSH_STATUS_SHIMMER: "off" })).toBe(false);
    expect(statusShimmerEnabled({ NO_COLOR: "1" })).toBe(false);
    expect(statusShimmerEnabled({ REDUCE_MOTION: "1" })).toBe(false);
    expect(statusShimmerEnabled({ TERM: "dumb" })).toBe(false);
  });

  test("keeps retry, approval and completed status rows static", () => {
    expect(isLiveWorkLabel("Working...")).toBe(true);
    expect(isLiveWorkLabel("Retrying (1/3) in 2s")).toBe(false);
    expect(isLiveWorkLabel("Waiting for approval")).toBe(false);
    expect(isLiveWorkLabel("Completed")).toBe(false);
  });

  test("moves a single cyan beam while preserving the label", () => {
    const label = "Working on a long operation";
    const first = paintWorkingLabel(label, 0);
    const last = paintWorkingLabel(label, 13);
    expect(stripAnsi(first)).toBe(label);
    expect(stripAnsi(last)).toBe(label);
    expect(first).toContain("\x1b[1;36m");
    expect(last).toContain("\x1b[1;36m");
    expect(first).not.toBe(last);
  });
});
