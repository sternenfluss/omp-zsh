import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  RpcFrameDecoder,
  extractPromptImages,
  extractPromptResultError,
  handleExtensionUiRequest,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
  type TtyChannel,
} from "../src/rpc-ui.ts";

function createMockTty(raw = false) {
  const input: TtyChannel["input"] & PassThrough = new PassThrough();
  let rawMode = false;
  if (raw) {
    input.isTTY = true;
    input.setRawMode = (mode) => { rawMode = mode; };
  }
  const output = new PassThrough();
  let outBuf = "";
  output.on("data", (chunk: Buffer) => {
    outBuf += chunk.toString("utf8");
  });
  return {
    tty: {
      input,
      output,
      close: () => {
        input.end();
        output.end();
      },
    },
    feed: (s: string) => input.write(s),
    getOutput: () => outBuf,
    isRaw: () => rawMode,
  };
}

describe("RpcFrameDecoder", () => {
  test("passes regular frames through and reassembles multi-part rpc_chunk frames", () => {
    const dec = new RpcFrameDecoder();
    expect(dec.push({ type: "ready", protocolVersion: 1 })).toEqual({
      type: "ready",
      protocolVersion: 1,
    });

    const payload = { type: "agent_end", messageCount: 2, text: "hello".repeat(100) };
    const bytes = Buffer.from(JSON.stringify(payload), "utf8");
    const mid = Math.floor(bytes.length / 2);
    const part0 = bytes.subarray(0, mid).toString("base64");
    const part1 = bytes.subarray(mid).toString("base64");

    expect(
      dec.push({
        type: "rpc_chunk",
        chunkId: "c1",
        index: 0,
        count: 2,
        byteLength: bytes.length,
        data: part0,
      }),
    ).toBeNull();

    expect(
      dec.push({
        type: "rpc_chunk",
        chunkId: "c1",
        index: 1,
        count: 2,
        byteLength: bytes.length,
        data: part1,
      }),
    ).toEqual(payload);
  });

  test("rejects out-of-order or mismatched rpc_chunk frames and recovers", () => {
    const dec = new RpcFrameDecoder();
    expect(() =>
      dec.push({ type: "rpc_chunk", chunkId: "bad", index: 1, count: 2, byteLength: 10, data: "e30=" }),
    ).toThrow();
    expect(dec.push({ type: "session_settled" })).toEqual({ type: "session_settled" });
  });
});

describe("extractPromptImages", () => {
  test("extracts existing local image files and preserves non-image @file references", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-img-test-"));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      writeFileSync(join(dir, "shot.png"), pngBytes);
      writeFileSync(join(dir, "app.ts"), "export const x = 1;\n");

      const res = extractPromptImages("Check @shot.png and @app.ts and @missing.png and @shot.png", dir);
      expect(res.images).toHaveLength(1);
      expect(res.images[0]).toEqual({
        type: "image",
        mimeType: "image/png",
        data: pngBytes.toString("base64"),
      });
      expect(res.message).toBe("Check [image: shot.png] and @app.ts and @missing.png and [image: shot.png]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("native plan review", () => {
  let dir: string;
  let path: string;
  let req: RpcExtensionUIRequest;
  const cancelled = { type: "extension_ui_response", id: "proposal", cancelled: true };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omp-plan-review-"));
    path = join(dir, "PLAN.md");
    writeFileSync(path, "# Proposed steps\nCheck results\n");
    req = {
      type: "extension_ui_request", id: "proposal", method: "select", approval: true,
      planFilePath: path, title: 'Approve plan "Build" and start implementation?\n\npreview only',
      options: ["Approve and execute", "Refine plan"], initialIndex: 0,
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("shows the full local plan once, escapes terminal controls, and approves only an explicit selection", async () => {
    const unsafePath = join(dir, "\x1b[2JPLAN.md");
    writeFileSync(unsafePath, "step\r\n".repeat(30) + "final step\r\x1b]52;c;unsafe\x07\x9b2J\u202e");
    const m = createMockTty(true);
    const result = handleExtensionUiRequest({
      ...req, planFilePath: unsafePath, title: `\x1b[31m${req.title}`,
    }, { tty: m.tty });
    expect(m.isRaw()).toBe(true);
    expect(m.getOutput()).toContain(dir);
    expect(m.getOutput()).toContain("PLAN.md");
    expect(m.getOutput()).toContain("final step");
    expect(m.getOutput()).not.toContain("preview only");
    expect(m.getOutput()).not.toMatch(/\x1b\[2J|\x1b\[31m|\x1b\]|[\x07\x9b\r\u202e]/);
    m.feed("\x1b[A\r");
    expect(await result).toEqual({ type: "extension_ui_response", id: "proposal", value: "Approve and execute" });
    expect(m.getOutput().match(/final step/g)).toHaveLength(1);
    expect(m.isRaw()).toBe(false);
  });

  test("Enter defaults to refine even with initialIndex 0; shortcuts and dismissal work in both input modes", async () => {
    for (const raw of [true, false]) {
      for (const [key, value] of [["", "Refine plan"], ["1", "Approve and execute"], ["2", "Refine plan"]]) {
        const m = createMockTty(raw);
        const result = handleExtensionUiRequest(req, { tty: m.tty });
        expect(m.getOutput()).toContain(path);
        m.feed(raw ? key || "\r" : `${key}\n`);
        expect(await result).toEqual({ type: "extension_ui_response", id: "proposal", value });
      }
      for (const key of raw ? ["\x1b", "\x03", "q", "\x1b[11~", "echo 1\r"] : ["c\n", "1xyz\n"]) {
        const m = createMockTty(raw);
        const result = handleExtensionUiRequest(req, { tty: m.tty });
        m.feed(key);
        expect(await result).toEqual(cancelled);
      }
    }
  });

  test("an edit of the same size or a deletion between display and approval cancels", async () => {
    for (const remove of [false, true]) {
      const m = createMockTty(true);
      const result = handleExtensionUiRequest(req, { tty: m.tty });
      if (remove) rmSync(path);
      else writeFileSync(path, "# Proposed steps\nErase results\n");
      m.feed("1");
      expect(await result).toEqual(cancelled);
      expect(m.getOutput()).toContain("Plan changed or unavailable");
    }
  });

  test("unreviewable artifacts and malformed requests cannot be approved based on the preview", async () => {
    const link = join(dir, "link.md");
    symlinkSync(path, link);
    for (const planFilePath of [undefined, "PLAN.md", join(dir, "missing"), dir, link]) {
      expect(await handleExtensionUiRequest({ ...req, planFilePath }, { tty: createMockTty().tty })).toEqual(cancelled);
    }
    expect(await handleExtensionUiRequest({ ...req, options: ["Approve and execute"] }, { tty: createMockTty().tty })).toEqual(cancelled);
    for (const content of [" \n", Buffer.from([0xff])]) {
      writeFileSync(path, content);
      expect(await handleExtensionUiRequest(req, { tty: createMockTty().tty })).toEqual(cancelled);
    }
    truncateSync(path, 1024 * 1024 + 1);
    expect(await handleExtensionUiRequest(req, { tty: createMockTty().tty })).toEqual(cancelled);
  });

  test("no TTY, server cancellation and timeout fail closed and release raw input", async () => {
    expect(await handleExtensionUiRequest(req, { tty: null })).toEqual(cancelled);
    const ac = new AbortController();
    const m = createMockTty(true);
    const pending = handleExtensionUiRequest(req, { tty: m.tty, signal: ac.signal });
    ac.abort();
    m.feed("1");
    expect(await pending).toEqual(cancelled);
    expect(m.isRaw()).toBe(false);
    const aborted = createMockTty();
    expect(await handleExtensionUiRequest(req, { tty: aborted.tty, signal: ac.signal })).toEqual(cancelled);
    expect(aborted.getOutput()).toBe("");
    const timed = createMockTty(true);
    expect(await handleExtensionUiRequest({ ...req, timeout: 20 }, { tty: timed.tty })).toEqual({
      ...cancelled, timedOut: true,
    });
    expect(timed.isRaw()).toBe(false);
  });
});

describe("handleExtensionUiRequest", () => {
  test("select handles approval choice, default initialIndex, cancel, timeout, AbortSignal, and non-TTY fail-closed", async () => {
    const baseReq: RpcExtensionUIRequest = {
      type: "extension_ui_request",
      id: "ui_1",
      method: "select",
      title: "Allow tool: bash",
      approval: true,
      message: "rm -rf ./dist",
      options: ["Approve", "Approve bash for this session", "Deny"],
      initialIndex: 0,
    };

    // 1. Numeric selection
    const m1 = createMockTty();
    const p1 = handleExtensionUiRequest(baseReq, { tty: m1.tty });
    m1.feed("2\n");
    expect(await p1).toEqual({
      type: "extension_ui_response",
      id: "ui_1",
      value: "Approve bash for this session",
    });
    expect(m1.getOutput()).toContain("Allow tool: bash");

    // 2. Empty Enter picks initialIndex
    const m2 = createMockTty();
    const p2 = handleExtensionUiRequest({ ...baseReq, id: "ui_2", initialIndex: 2 }, { tty: m2.tty });
    m2.feed("\n");
    expect(await p2).toEqual({ type: "extension_ui_response", id: "ui_2", value: "Deny" });

    // 3. Explicit cancel
    const m3 = createMockTty();
    const p3 = handleExtensionUiRequest({ ...baseReq, id: "ui_3" }, { tty: m3.tty });
    m3.feed("c\n");
    expect(await p3).toEqual({ type: "extension_ui_response", id: "ui_3", cancelled: true });

    // 4. Server-issued cancel via AbortSignal
    const m4 = createMockTty();
    const ac = new AbortController();
    const p4 = handleExtensionUiRequest({ ...baseReq, id: "ui_4" }, { tty: m4.tty, signal: ac.signal });
    ac.abort();
    expect(await p4).toEqual({ type: "extension_ui_response", id: "ui_4", cancelled: true });

    // 5. Timeout cancels with timedOut: true
    const m5 = createMockTty();
    const p5 = handleExtensionUiRequest({ ...baseReq, id: "ui_5", timeout: 25 }, { tty: m5.tty });
    expect(await p5).toEqual({
      type: "extension_ui_response",
      id: "ui_5",
      cancelled: true,
      timedOut: true,
    });

    // 6. Non-TTY fails closed cleanly without hanging
    expect(await handleExtensionUiRequest({ ...baseReq, id: "ui_6" }, { tty: null })).toEqual({
      type: "extension_ui_response",
      id: "ui_6",
      cancelled: true,
    });
  });

  test("confirm, input, form cancellation, and fire-and-forget presentation methods", async () => {
    const mConfirm = createMockTty();
    const pc = handleExtensionUiRequest(
      { type: "extension_ui_request", id: "c1", method: "confirm", title: "Continue?" },
      { tty: mConfirm.tty },
    );
    mConfirm.feed("y\n");
    expect(await pc).toEqual({ type: "extension_ui_response", id: "c1", confirmed: true });

    const mInput = createMockTty();
    const pi = handleExtensionUiRequest(
      { type: "extension_ui_request", id: "i1", method: "input", title: "Enter name" },
      { tty: mInput.tty },
    );
    mInput.feed("alice\n");
    expect(await pi).toEqual({ type: "extension_ui_response", id: "i1", value: "alice" });

    // form cancels cleanly with hint to use :tui
    let errText = "";
    const stderr = new PassThrough();
    stderr.on("data", (d: Buffer) => {
      errText += d.toString("utf8");
    });
    expect(
      await handleExtensionUiRequest(
        { type: "extension_ui_request", id: "f1", method: "form" },
        { stderr, tty: null },
      ),
    ).toEqual({ type: "extension_ui_response", id: "f1", cancelled: true });
    expect(errText).toContain(":tui");

    // Fire-and-forget returns null
    expect(isFireAndForgetUiMethod("notify")).toBe(true);
    expect(
      await handleExtensionUiRequest(
        { type: "extension_ui_request", id: "n1", method: "setStatus", message: "ok" },
        { stderr, tty: null },
      ),
    ).toBeNull();

    // notify uses notifyType in omp v19+ (and falls back to level)
    errText = "";
    expect(
      await handleExtensionUiRequest(
        { type: "extension_ui_request", id: "n2", method: "notify", notifyType: "warning", message: "cost warning" },
        { stderr, tty: null },
      ),
    ).toBeNull();
    expect(errText).toContain("cost warning");

    errText = "";
    expect(
      await handleExtensionUiRequest(
        { type: "extension_ui_request", id: "n3", method: "notify", notifyType: "info", message: "quiet info" },
        { stderr, tty: null },
      ),
    ).toBeNull();
    expect(errText).toBe("");

    // extractPromptResultError supports RpcPromptError objects and legacy strings
    expect(extractPromptResultError({ message: "Cost cap reached", code: "cost_cap", retryable: false })).toBe(
      "Cost cap reached",
    );
    expect(extractPromptResultError("plain failure")).toBe("plain failure");
    expect(extractPromptResultError({ message: "   " })).toBeUndefined();
    expect(extractPromptResultError(undefined)).toBeUndefined();
  });
});
