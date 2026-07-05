"use client";

import type { WebcamStatus } from "@/hooks/useWebcam";

const COPY: Record<Exclude<WebcamStatus, "active">, { title: string; body: string }> = {
  idle: { title: "Camera off", body: "Starting your camera…" },
  requesting: {
    title: "Allow camera access",
    body: "Your browser is asking for permission — hit Allow so you can be in the picture.",
  },
  denied: {
    title: "Camera blocked",
    body: "Camera access was denied. Enable it for this site in your browser's site settings, then retry.",
  },
  unavailable: {
    title: "No camera found",
    body: "We couldn't find a camera on this device.",
  },
  busy: {
    title: "Camera unavailable",
    body: "Another app might be using your camera, or it refused to start. Close other apps and retry.",
  },
  error: {
    title: "Camera stopped",
    body: "Your camera stream ended unexpectedly. Retry to restart it.",
  },
};

export function CameraOverlay({
  status,
  onRetry,
}: {
  status: Exclude<WebcamStatus, "active">;
  onRetry: () => void;
}) {
  const { title, body } = COPY[status];
  const busyState = status === "idle" || status === "requesting";
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
      <p className="text-3xl">{busyState ? "🎥" : "🚫"}</p>
      <p className="font-medium">{title}</p>
      <p className="max-w-xs text-sm text-white/60">{body}</p>
      {!busyState && (
        <button
          onClick={onRetry}
          className="mt-1 rounded-full bg-white/15 px-5 py-2 text-sm hover:bg-white/25"
        >
          Retry camera
        </button>
      )}
    </div>
  );
}
