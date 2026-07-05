/**
 * Photo-strip compositor.
 *
 * The two frames almost never share an aspect ratio (portrait phone vs
 * landscape laptop), so the strip uses fixed square cells and cover-crops
 * each frame into its cell: scale uniformly until the cell is covered,
 * center, and crop the overflow. Nothing is ever stretched.
 *
 * Both clients render the strip locally from the same two frames in the
 * same participant order, so both end up with pixel-identical strips
 * without either side uploading anything.
 */

const CELL = 720;
const MARGIN = 30;
const GAP = 26;
const FOOTER = 78;

function drawCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  const sx = (img.width - sw) / 2;
  const sy = (img.height - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("frame decode failed"));
    img.src = dataUrl;
  });
}

/** Frames in canonical participant order (leader first) so both clients
 * produce the identical strip. Returns a JPEG dataURL. */
export async function composeStrip(frames: [string, string], takenAt: Date): Promise<string> {
  const images = await Promise.all(frames.map(loadImage));

  const width = CELL + MARGIN * 2;
  const height = MARGIN + CELL + GAP + CELL + FOOTER + MARGIN;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#f7f1e8";
  ctx.fillRect(0, 0, width, height);

  let y = MARGIN;
  for (const img of images) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(MARGIN, y, CELL, CELL);
    ctx.clip();
    drawCover(ctx, img, MARGIN, y, CELL, CELL);
    ctx.restore();
    // thin keyline so a bright frame doesn't bleed into the paper
    ctx.strokeStyle = "rgba(0,0,0,0.18)";
    ctx.lineWidth = 2;
    ctx.strokeRect(MARGIN + 1, y + 1, CELL - 2, CELL - 2);
    y += CELL + GAP;
  }

  const date = takenAt.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  ctx.fillStyle = "#8a7a68";
  ctx.textAlign = "center";
  ctx.font = "600 26px Georgia, 'Times New Roman', serif";
  ctx.fillText("TWO-BOOTH", width / 2, y + 26);
  ctx.font = "20px Georgia, 'Times New Roman', serif";
  ctx.fillText(`♥ ${date} ♥`, width / 2, y + 56);

  return canvas.toDataURL("image/jpeg", 0.92);
}
