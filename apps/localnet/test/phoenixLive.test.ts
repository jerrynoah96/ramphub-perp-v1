import { afterEach, describe, expect, it, vi } from "vitest";

import { PhoenixLive, type LiveEvent } from "../src/phoenixLive.js";

/**
 * Node's WebSocket (undici) fires `error` again when a failing connection is
 * closed, and then `close`. A handler that closes on error must not recurse.
 */
class FailingSocket {
  static created: FailingSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private closing = false;

  constructor(readonly url: string) {
    FailingSocket.created.push(this);
  }

  send() {}

  close() {
    // As undici: closing a failing connection reports the failure again.
    this.onerror?.();
    if (this.closing) return;
    this.closing = true;
    this.onclose?.();
  }

  fail() {
    this.onerror?.();
  }
}

describe("PhoenixLive connection failures", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    FailingSocket.created = [];
  });

  it("survives an error that close() reports again, and reconnects with backoff", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FailingSocket);
    const events: LiveEvent[] = [];
    const live = new PhoenixLive(["SOL"], (e) => events.push(e), "wss://example.invalid");
    live.start();
    expect(FailingSocket.created).toHaveLength(1);

    expect(() => FailingSocket.created[0]!.fail()).not.toThrow();
    expect(events).toEqual([{ event: "liveDisconnected", reason: "closed" }]);
    vi.advanceTimersByTime(1_000);
    expect(FailingSocket.created).toHaveLength(2);

    // The next failure waits twice as long.
    FailingSocket.created[1]!.fail();
    vi.advanceTimersByTime(1_999);
    expect(FailingSocket.created).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FailingSocket.created).toHaveLength(3);

    live.stop();
    vi.advanceTimersByTime(60_000);
    expect(FailingSocket.created).toHaveLength(3);
  });
});
