// Wire protocol for the booth. Everything flows over a single Supabase
// Realtime channel per room: presence carries durable-ish per-client state
// (who's here, who's ready, who's paired with whom) and broadcast carries
// transient events (clock sync, countdown start, frames, aborts).
//
// Design rules that keep the handshake race-free:
// - Presence is the source of truth for membership and readiness. It
//   re-syncs automatically after refreshes/reconnects, so no client can
//   miss it the way a one-off broadcast can be missed.
// - Only the deterministic leader (first participant in the canonical
//   ordering) schedules a countdown, and every countdown gets a unique
//   captureId. All countdown/frame/abort messages carry the captureId so
//   duplicates and stragglers from a cancelled attempt are ignorable.
// - The shared shutter moment is a single timestamp in the *sender's*
//   clock; each receiver converts it to local time using its measured
//   peer clock offset (see clockSync.ts) instead of running its own timer.

export type ClientId = string;

export interface PresenceMeta {
  clientId: ClientId;
  /** Client-clock join time. Used only for a *consistent* ordering across
   * clients (everyone sees the same payloads), never as real time. */
  joinedAt: number;
  ready: boolean;
  /** Set once paired; lets late joiners see the room is taken even if
   * clock skew would sort them into the first two. */
  pairedWith: ClientId | null;
}

export type BoothMessage =
  | { type: "clock_ping"; from: ClientId; to: ClientId; pingId: string; t0: number }
  | {
      type: "clock_pong";
      from: ClientId;
      to: ClientId;
      pingId: string;
      t0: number; // requester send time (requester clock)
      t1: number; // our receive time (our clock)
      t2: number; // our send time (our clock)
    }
  | {
      type: "countdown_start";
      from: ClientId;
      captureId: string;
      /** Shutter moment in the leader's clock. */
      startAt: number;
    }
  | { type: "abort"; from: ClientId; captureId: string; reason: AbortReason }
  | { type: "capture_failed"; from: ClientId; captureId: string }
  | {
      type: "frame_chunk";
      from: ClientId;
      captureId: string;
      seq: number;
      total: number;
      data: string;
    }
  | { type: "frame_request"; from: ClientId; captureId: string };

export type AbortReason =
  | "user_cancelled"
  | "partner_left"
  | "not_ready" // countdown_start arrived but receiver was no longer ready
  | "too_late" // countdown_start arrived with too little lead time left
  | "camera_failed";

export const ABORT_NOTICES: Record<AbortReason, string> = {
  user_cancelled: "Countdown cancelled.",
  partner_left: "Your partner disconnected during the countdown.",
  not_ready: "You two got out of sync — hit ready again!",
  too_late: "The network was too slow to sync that countdown. Try again!",
  camera_failed: "A camera failed during capture. Try again!",
};

/** ms between countdown_start being scheduled and the shutter firing.
 * Long enough to absorb broadcast delivery jitter + show 3·2·1. */
export const COUNTDOWN_LEAD_MS = 4000;

/** If countdown_start arrives with less than this much lead left, the
 * receiver aborts instead of firing a desynced shutter. */
export const MIN_LEAD_MS = 600;

/** Canonical participant ordering: every client sorts the same presence
 * payloads, so every client agrees on who the two participants are and
 * which of them is the leader — no election messages needed. */
export function sortMetas(metas: PresenceMeta[]): PresenceMeta[] {
  return [...metas].sort(
    (a, b) => a.joinedAt - b.joinedAt || a.clientId.localeCompare(b.clientId)
  );
}
