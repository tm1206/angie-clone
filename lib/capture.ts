/**
 * Frame grabbing, compression, and chunked transport.
 *
 * Frames travel peer→peer over Realtime broadcast (no Storage bucket, no
 * server), which imposes two constraints:
 * - Realtime payloads have a hard size cap (256KB-ish depending on plan)
 *   and the JS client rate-limits outgoing messages (~10/s by default).
 * - So frames are compressed to a byte budget, then split into chunks
 *   small enough that any single message is far below the cap, sent with
 *   spacing that stays under the rate limit.
 */

/** Longest edge of a captured frame. Plenty for a strip cell. */
const MAX_CAPTURE_EDGE = 1280;

/** Byte budget for the *base64 dataURL* of a frame (~110KB of JPEG). */
const FRAME_BUDGET_CHARS = 150_000;

export const CHUNK_CHARS = 48_000;
export const CHUNK_SPACING_MS = 130; // ~7.5 msgs/s, under the 10/s default

/** Draw the current video frame to a canvas, capped to MAX_CAPTURE_EDGE.
 * Returns null if the video has no usable frame (camera died). */
export function grabFrame(video: HTMLVideoElement): HTMLCanvasElement | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) return null;
  const scale = Math.min(1, MAX_CAPTURE_EDGE / Math.max(vw, vh));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Compress to a JPEG dataURL under FRAME_BUDGET_CHARS: step quality down
 * first, then downscale, so we always converge on something sendable. */
export function compressFrame(canvas: HTMLCanvasElement): string {
  let current = canvas;
  for (let pass = 0; pass < 6; pass++) {
    for (const q of [0.82, 0.7, 0.58, 0.48]) {
      const url = current.toDataURL("image/jpeg", q);
      if (url.length <= FRAME_BUDGET_CHARS) return url;
    }
    const smaller = document.createElement("canvas");
    smaller.width = Math.max(160, Math.round(current.width * 0.75));
    smaller.height = Math.max(160, Math.round(current.height * 0.75));
    smaller.getContext("2d")!.drawImage(current, 0, 0, smaller.width, smaller.height);
    current = smaller;
  }
  return current.toDataURL("image/jpeg", 0.4);
}

export function chunkFrame(dataUrl: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < dataUrl.length; i += CHUNK_CHARS) {
    chunks.push(dataUrl.slice(i, i + CHUNK_CHARS));
  }
  return chunks;
}

/** Reassembles chunked frames keyed by captureId:sender. Chunks can arrive
 * duplicated (resends) — seq-addressed writes make that harmless. */
export class FrameReassembler {
  private buffers = new Map<string, { parts: (string | undefined)[]; got: number; total: number }>();

  /** Returns the full dataURL when the last missing chunk lands. */
  add(key: string, seq: number, total: number, data: string): string | null {
    let buf = this.buffers.get(key);
    if (!buf || buf.total !== total) {
      buf = { parts: new Array<string | undefined>(total), got: 0, total };
      this.buffers.set(key, buf);
    }
    if (seq < 0 || seq >= total || buf.parts[seq] !== undefined) return null;
    buf.parts[seq] = data;
    buf.got++;
    if (buf.got === total) {
      this.buffers.delete(key);
      return buf.parts.join("");
    }
    return null;
  }

  hasPartial(key: string): boolean {
    return this.buffers.has(key);
  }

  clear(): void {
    this.buffers.clear();
  }
}
