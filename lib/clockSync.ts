/**
 * NTP-style peer clock offset estimation over the realtime channel.
 *
 * A shared countdown timestamp is only as good as the two clients'
 * agreement on what time it is. Device clocks are routinely off by
 * seconds (sometimes minutes), so the leader's `startAt` cannot be used
 * raw. Each client pings its partner:
 *
 *   t0 = my send time, t1 = partner receive, t2 = partner reply send,
 *   t3 = my receive time (all in the respective local clocks)
 *
 *   rtt    = (t3 - t0) - (t2 - t1)
 *   offset = ((t1 - t0) + (t2 - t3)) / 2   // partnerClock - myClock
 *
 * The offset error is bounded by the asymmetry of the two network legs,
 * so we keep several samples and use the median of the lowest-RTT half —
 * high-RTT samples are the ones most likely to be asymmetric.
 *
 * If sampling never succeeds (pongs lost), offset() returns 0 and the
 * app degrades to trusting raw clocks — visibly imperfect sync beats a
 * booth that refuses to fire.
 */
export class ClockSync {
  private samples: { offset: number; rtt: number }[] = [];

  addSample(t0: number, t1: number, t2: number, t3: number): void {
    const rtt = t3 - t0 - (t2 - t1);
    if (rtt < 0 || rtt > 10_000) return; // nonsense sample
    const offset = (t1 - t0 + (t2 - t3)) / 2;
    this.samples.push({ offset, rtt });
    if (this.samples.length > 12) this.samples.shift();
  }

  /** Estimated partnerClock − myClock in ms. */
  get offset(): number {
    if (this.samples.length === 0) return 0;
    const byRtt = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const best = byRtt.slice(0, Math.max(1, Math.ceil(byRtt.length / 2)));
    const offsets = best.map((s) => s.offset).sort((a, b) => a - b);
    return offsets[Math.floor(offsets.length / 2)];
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  reset(): void {
    this.samples = [];
  }
}
