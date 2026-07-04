/**
 * Per-tab identity and capture cache, both in sessionStorage:
 *
 * - clientId survives a refresh of the same tab, so a refreshing partner
 *   rejoins presence under the same identity and the pair resumes instead
 *   of the survivor seeing a stranger.
 * - The last captured frame is cached so that after a refresh (or for a
 *   partner who never received it) the frame can be re-served on
 *   frame_request without re-shooting.
 */

export function getClientId(roomId: string): string {
  const key = `booth:client:${roomId}`;
  try {
    let id = sessionStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    // storage blocked (rare private modes): identity won't survive refresh
    return crypto.randomUUID();
  }
}

export interface CachedFrame {
  captureId: string;
  dataUrl: string;
  at: number;
}

const FRAME_TTL_MS = 10 * 60 * 1000;

export function cacheFrame(roomId: string, frame: CachedFrame): void {
  try {
    sessionStorage.setItem(`booth:frame:${roomId}`, JSON.stringify(frame));
  } catch {
    // quota/blocked — recovery after refresh just won't be available
  }
}

export function readCachedFrame(roomId: string): CachedFrame | null {
  try {
    const raw = sessionStorage.getItem(`booth:frame:${roomId}`);
    if (!raw) return null;
    const frame = JSON.parse(raw) as CachedFrame;
    if (Date.now() - frame.at > FRAME_TTL_MS) return null;
    return frame;
  } catch {
    return null;
  }
}
