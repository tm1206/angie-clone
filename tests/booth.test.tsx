/**
 * Protocol integration tests: multiple real useBooth instances talk over an
 * in-memory fake of Supabase Realtime (presence + self-echoing broadcast
 * with async delivery), driven by fake timers. This exercises the actual
 * handshake logic — pairing, leader election, countdown scheduling, aborts,
 * frame exchange — not a re-implementation of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/* ---------- fake realtime ---------- */

type Handler = (x: unknown) => void;

class FakeChannel {
  presenceHandlers: Handler[] = [];
  broadcastHandlers: Handler[] = [];
  key: string;
  subscribed = false;
  tracked: Record<string, unknown> | null = null;

  constructor(
    public bus: FakeBus,
    public topic: string,
    opts: { config?: { presence?: { key?: string } } }
  ) {
    this.key = opts?.config?.presence?.key ?? "anon";
  }

  on(type: string, _filter: unknown, cb: Handler) {
    if (type === "presence") this.presenceHandlers.push(cb);
    else this.broadcastHandlers.push(cb);
    return this;
  }

  subscribe(cb: (s: string) => void) {
    setTimeout(() => {
      if (this.bus.channels.includes(this)) {
        this.subscribed = true;
        cb("SUBSCRIBED");
        this.bus.sync(this.topic);
      }
    }, 1);
    return this;
  }

  async track(meta: Record<string, unknown>) {
    this.tracked = { ...meta };
    this.bus.sync(this.topic);
    return "ok";
  }

  async untrack() {
    this.tracked = null;
    this.bus.sync(this.topic);
    return "ok";
  }

  async send({ payload }: { payload: unknown }) {
    setTimeout(() => {
      for (const ch of [...this.bus.channels]) {
        if (ch.topic === this.topic && ch.subscribed) {
          for (const h of ch.broadcastHandlers) h({ payload });
        }
      }
    }, 1);
    return "ok";
  }

  presenceState() {
    const st: Record<string, unknown[]> = {};
    for (const ch of this.bus.channels) {
      if (ch.topic === this.topic && ch.subscribed && ch.tracked) {
        (st[ch.key] ??= []).push({ ...ch.tracked, presence_ref: "r" });
      }
    }
    return st;
  }
}

class FakeBus {
  channels: FakeChannel[] = [];

  channel(topic: string, opts: { config?: { presence?: { key?: string } } }) {
    const ch = new FakeChannel(this, topic, opts);
    this.channels.push(ch);
    return ch;
  }

  async removeChannel(ch: FakeChannel) {
    ch.subscribed = false;
    ch.tracked = null;
    this.channels = this.channels.filter((c) => c !== ch);
    this.sync(ch.topic);
    return "ok";
  }

  sync(topic: string) {
    setTimeout(() => {
      for (const ch of [...this.channels]) {
        if (ch.topic === topic && ch.subscribed) {
          for (const h of ch.presenceHandlers) h({});
        }
      }
    }, 1);
  }

  reset() {
    this.channels = [];
  }
}

/* ---------- module mocks ---------- */

const H = vi.hoisted(() => ({
  bus: null as unknown as {
    channel: (t: string, o: unknown) => unknown;
    removeChannel: (c: unknown) => Promise<string>;
    reset: () => void;
  },
  nextClient: 0,
}));

vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    channel: (t: string, o: unknown) => H.bus.channel(t, o),
    removeChannel: (c: unknown) => H.bus.removeChannel(c),
  }),
}));

vi.mock("@/lib/rooms", () => ({
  getRoom: async () => ({
    status: "ok",
    room: { id: "room-1", expiresAt: "2999-01-01" },
  }),
}));

vi.mock("@/lib/session", () => ({
  // jsdom shares one sessionStorage across "clients", so identity and the
  // frame cache are faked per-instance here.
  getClientId: () => `client-${String.fromCharCode(97 + H.nextClient++)}`,
  cacheFrame: () => {},
  readCachedFrame: () => null,
}));

vi.mock("@/lib/capture", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/capture")>();
  return {
    ...orig,
    // no canvas in jsdom: a truthy video "captures", null video fails
    grabFrame: (video: unknown) => (video ? ({} as HTMLCanvasElement) : null),
    compressFrame: () => "data:image/jpeg;base64," + "f".repeat(100_000),
  };
});

vi.mock("@/lib/composite", () => ({
  composeStrip: async (frames: [string, string]) =>
    "strip:" + frames.map((f) => f.length).join("+"),
}));

import { useBooth, type BoothState, type BoothActions } from "@/hooks/useBooth";

/* ---------- harness ---------- */

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface Client {
  state: () => BoothState & BoothActions;
  mount: () => Promise<void>;
  unmount: () => Promise<void>;
}

const roots: Root[] = [];

function makeClient(roomId: string, hasCamera = true): Client {
  const el = document.createElement("div");
  const root = createRoot(el);
  roots.push(root);
  let latest: (BoothState & BoothActions) | null = null;
  const video = hasCamera ? ({} as HTMLVideoElement) : null;

  function Host() {
    latest = useBooth(roomId, () => video);
    return null;
  }

  return {
    state: () => {
      if (!latest) throw new Error("not mounted");
      return latest;
    },
    mount: () => act(async () => root.render(<Host />)),
    unmount: () => act(async () => root.unmount()),
  };
}

/** Advance fake time inside act so React flushes the resulting updates. */
const flush = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function pairUp(room = "room-1") {
  const a = makeClient(room);
  const b = makeClient(room);
  await a.mount();
  await flush(20);
  await b.mount();
  await flush(50);
  return { a, b };
}

async function bothReady(a: Client, b: Client) {
  await act(async () => a.state().setReady(true));
  await flush(20);
  await act(async () => b.state().setReady(true));
  await flush(50); // countdown_start round trip
}

beforeEach(() => {
  vi.useFakeTimers();
  H.bus = new FakeBus();
  H.nextClient = 0;
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  vi.useRealTimers();
});

/* ---------- tests ---------- */

describe("pairing", () => {
  it("waits alone, pairs when the partner arrives, agrees on one leader", async () => {
    const a = makeClient("room-1");
    await a.mount();
    await flush(20);
    expect(a.state().phase).toBe("waiting");

    const b = makeClient("room-1");
    await b.mount();
    await flush(50);
    expect(a.state().phase).toBe("paired");
    expect(b.state().phase).toBe("paired");
    expect(a.state().isLeader !== b.state().isLeader).toBe(true);
  });

  it("rejects a third client as full", async () => {
    const { a, b } = await pairUp();
    const c = makeClient("room-1");
    await c.mount();
    await flush(50);
    expect(c.state().phase).toBe("full");
    expect(a.state().phase).toBe("paired");
    expect(b.state().phase).toBe("paired");
  });
});

describe("countdown + capture", () => {
  it("runs the full flow to identical strips on both sides", async () => {
    const { a, b } = await pairUp();
    await bothReady(a, b);

    expect(a.state().phase).toBe("countdown");
    expect(b.state().phase).toBe("countdown");
    // shared shutter moment, roughly the lead time away
    expect(a.state().shutterAt).not.toBeNull();
    const lead = a.state().shutterAt! - Date.now();
    expect(lead).toBeGreaterThan(3000);
    expect(lead).toBeLessThanOrEqual(4100);

    // to the shutter and through the chunked exchange
    await flush(4200);
    await flush(3000);

    expect(a.state().phase).toBe("done");
    expect(b.state().phase).toBe("done");
    expect(a.state().strip).toBe(b.state().strip);
    expect(a.state().strip).toMatch(/^strip:/);
  });

  it("only fires when BOTH are ready", async () => {
    const { a, b } = await pairUp();
    await act(async () => a.state().setReady(true));
    await flush(500);
    expect(a.state().phase).toBe("paired");
    expect(b.state().partnerReady).toBe(true);
    expect(b.state().phase).toBe("paired");
  });

  it("cancel during countdown aborts both sides and clears ready", async () => {
    const { a, b } = await pairUp();
    await bothReady(a, b);
    expect(b.state().phase).toBe("countdown");

    await act(async () => a.state().cancelCountdown());
    await flush(100);
    expect(a.state().phase).toBe("paired");
    expect(b.state().phase).toBe("paired");
    expect(a.state().meReady).toBe(false);
    expect(b.state().meReady).toBe(false);

    // no zombie shutter later
    await flush(5000);
    expect(a.state().phase).toBe("paired");
    expect(b.state().phase).toBe("paired");
  });

  it("aborts when the partner disconnects mid-countdown", async () => {
    const { a, b } = await pairUp();
    await bothReady(a, b);
    await b.unmount();
    // the abort is debounced ~500ms so a leave+join presence UPDATE
    // (partner re-tracking) can't false-abort a countdown
    await flush(700);
    expect(a.state().phase).toBe("waiting");
    expect(a.state().notice).toMatch(/disconnected/i);
    await flush(5000);
    expect(a.state().phase).toBe("waiting"); // never fired
  });

  it("discards the good frame when the partner's camera fails at the shutter", async () => {
    const a = makeClient("room-1", true);
    const b = makeClient("room-1", false); // camera yields no frame
    await a.mount();
    await flush(20);
    await b.mount();
    await flush(50);
    await bothReady(a, b);
    expect(a.state().phase).toBe("countdown");

    await flush(4200);
    await flush(500);
    expect(b.state().phase).toBe("paired"); // own capture failed
    expect(a.state().phase).toBe("paired"); // partner told us; frame discarded
    expect(a.state().strip).toBeNull();
    expect(a.state().myFrame).toBeNull();
  });
});

describe("presence resilience", () => {
  it("holds the seat during a partner refresh and re-pairs on return", async () => {
    const { a, b } = await pairUp();
    await b.unmount();
    await flush(2000); // less than the 12s grace
    expect(a.state().partnerPresent).toBe(false);
    expect(a.state().partnerReconnecting).toBe(true);
    expect(a.state().phase).toBe("paired");

    // partner comes back (fresh mount = new clientId in this fake, so
    // emulate "same person" by just checking a NEW pairing still works)
    const b2 = makeClient("room-1");
    await b2.mount();
    await flush(15000);
    expect([a.state().phase, b2.state().phase]).toEqual(["paired", "paired"]);
  });

  it("returns to waiting after the grace period expires", async () => {
    const { a, b } = await pairUp();
    await b.unmount();
    await flush(13000);
    expect(a.state().phase).toBe("waiting");
    expect(a.state().partnerPresent).toBe(false);
  });
});
