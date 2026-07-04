import { describe, expect, it } from "vitest";
import { ClockSync } from "@/lib/clockSync";
import { chunkFrame, FrameReassembler } from "@/lib/capture";
import { sortMetas } from "@/lib/protocol";

describe("ClockSync", () => {
  it("recovers a constant clock offset from symmetric samples", () => {
    const cs = new ClockSync();
    // partner clock = my clock + 5000, network 40ms each way
    for (let i = 0; i < 6; i++) {
      const t0 = 1000 + i * 500;
      const t1 = t0 + 40 + 5000;
      const t2 = t1 + 1;
      const t3 = t0 + 81;
      cs.addSample(t0, t1, t2, t3);
    }
    expect(cs.offset).toBeCloseTo(5000, -1);
  });

  it("prefers low-RTT samples when legs are asymmetric", () => {
    const cs = new ClockSync();
    // clean sample: true offset 0, 30ms symmetric
    cs.addSample(0, 30, 31, 61);
    // garbage samples: huge asymmetric delay skews measured offset
    for (let i = 0; i < 4; i++) {
      cs.addSample(1000 * i, 1000 * i + 900, 1000 * i + 901, 1000 * i + 1000);
    }
    // median of best half should stay near the clean measurements
    expect(Math.abs(cs.offset)).toBeLessThan(450);
  });

  it("returns 0 with no samples and rejects nonsense", () => {
    const cs = new ClockSync();
    expect(cs.offset).toBe(0);
    cs.addSample(100, 50, 51, 90); // negative rtt
    expect(cs.sampleCount).toBe(0);
  });
});

describe("frame chunking", () => {
  it("round-trips through the reassembler, tolerating duplicates and disorder", () => {
    const data = "data:image/jpeg;base64," + "ab".repeat(80_000);
    const chunks = chunkFrame(data);
    expect(chunks.length).toBeGreaterThan(1);

    const r = new FrameReassembler();
    const shuffled = chunks
      .map((c, seq) => ({ c, seq }))
      .sort(() => Math.random() - 0.5);
    // duplicate the first chunk to simulate a resend
    shuffled.push(shuffled[0]);
    let result: string | null = null;
    for (const { c, seq } of shuffled) {
      const full = r.add("k", seq, chunks.length, c);
      if (full) result = full;
    }
    expect(result).toBe(data);
  });
});

describe("participant ordering", () => {
  it("is identical regardless of local array order", () => {
    const a = { clientId: "aaa", joinedAt: 5, ready: false, pairedWith: null };
    const b = { clientId: "bbb", joinedAt: 5, ready: false, pairedWith: null };
    const c = { clientId: "ccc", joinedAt: 2, ready: false, pairedWith: null };
    expect(sortMetas([a, b, c]).map((m) => m.clientId)).toEqual(
      sortMetas([b, c, a]).map((m) => m.clientId)
    );
    expect(sortMetas([a, b, c])[0].clientId).toBe("ccc");
  });
});
