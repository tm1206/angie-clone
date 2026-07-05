"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useWebcam } from "@/hooks/useWebcam";
import { useBooth, type BoothPhase } from "@/hooks/useBooth";
import { CountdownOverlay } from "@/components/CountdownOverlay";
import { CameraOverlay } from "@/components/CameraOverlay";

export default function RoomPage() {
  const params = useParams<{ id: string }>();
  const roomId = typeof params.id === "string" ? params.id : "";

  const webcam = useWebcam();
  const booth = useBooth(roomId, webcam.getVideo);

  // Camera is required to participate: start it once we're actually in the
  // room, and drop readiness if it dies underneath us.
  const inRoom = ["waiting", "paired", "countdown", "exchanging", "done"].includes(
    booth.phase
  );
  useEffect(() => {
    if (inRoom && webcam.status === "idle") void webcam.start("user");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inRoom, webcam.status]);
  useEffect(() => {
    if (webcam.status !== "active" && booth.meReady) booth.setReady(false);
    if (webcam.status !== "active" && booth.phase === "countdown") {
      booth.cancelCountdown();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webcam.status]);

  const blocking = renderBlockingPhase(booth.phase, booth.retryConnect);
  if (blocking) return blocking;

  return (
    <main className="mx-auto flex w-full max-w-lg flex-1 flex-col gap-4 px-4 py-6">
      <header className="flex items-center justify-between">
        <Link href="/" className="text-sm text-white/40 hover:text-white/70">
          ← Two-Booth
        </Link>
        <PartnerChip
          present={booth.partnerPresent}
          ready={booth.partnerReady}
          reconnecting={booth.partnerReconnecting}
          havePartner={booth.phase !== "waiting"}
        />
      </header>

      {booth.reconnectAttempt > 0 && (
        <Banner tone="warn">
          Connection wobbly — reconnecting (attempt {booth.reconnectAttempt})…
        </Banner>
      )}
      {booth.notice && <Banner tone="info">{booth.notice}</Banner>}

      {/* --- camera stage --- */}
      <div className="relative overflow-hidden rounded-3xl bg-black shadow-2xl">
        <video
          ref={webcam.attachVideo}
          autoPlay
          playsInline
          muted
          className={`aspect-[4/3] w-full object-cover ${
            webcam.facing === "user" ? "mirror" : ""
          }`}
        />
        {booth.phase === "countdown" && booth.shutterAt && (
          <CountdownOverlay shutterAt={booth.shutterAt} />
        )}
        {booth.myFrame && booth.phase === "exchanging" && (
          <div className="shutter-flash pointer-events-none absolute inset-0 bg-white" />
        )}
        {webcam.status !== "active" && (
          <CameraOverlay status={webcam.status} onRetry={() => webcam.start(webcam.facing)} />
        )}
        {webcam.canFlip && webcam.status === "active" && booth.phase !== "countdown" && (
          <button
            onClick={webcam.flip}
            className="absolute right-3 top-3 rounded-full bg-black/50 px-3 py-2 text-sm backdrop-blur hover:bg-black/70"
            aria-label="Switch camera"
          >
            🔄
          </button>
        )}
      </div>

      {/* --- phase panel --- */}
      {booth.phase === "waiting" && <SharePanel roomId={roomId} />}

      {booth.phase === "paired" && (
        <div className="flex flex-col items-center gap-3">
          <p className="text-sm text-white/60">
            {booth.meReady
              ? booth.partnerReady
                ? "Both ready — starting!"
                : "Waiting for your partner to be ready…"
              : "You're both here! Hit ready when you want to shoot."}
          </p>
          <button
            onClick={() => booth.setReady(!booth.meReady)}
            disabled={webcam.status !== "active"}
            className={`w-full rounded-full px-8 py-4 text-lg font-semibold transition disabled:opacity-40 ${
              booth.meReady
                ? "bg-white/10 text-white/70 hover:bg-white/20"
                : "bg-rose-500 text-white shadow-lg shadow-rose-500/25 hover:bg-rose-400"
            }`}
          >
            {booth.meReady ? "Cancel ready" : "I'm ready 📸"}
          </button>
          {webcam.status !== "active" && (
            <p className="text-xs text-amber-300/80">
              Enable your camera to get ready.
            </p>
          )}
        </div>
      )}

      {booth.phase === "countdown" && (
        <button
          onClick={booth.cancelCountdown}
          className="w-full rounded-full bg-white/10 px-8 py-3 text-white/70 hover:bg-white/20"
        >
          Cancel
        </button>
      )}

      {booth.phase === "exchanging" && (
        <div className="flex flex-col items-center gap-2 text-sm text-white/60">
          {booth.exchangeStatus === "failed" ? (
            <>
              <p className="text-amber-300/90">
                Your partner&apos;s photo never arrived.
              </p>
              <button
                onClick={booth.retake}
                className="rounded-full bg-rose-500 px-6 py-2.5 font-medium text-white hover:bg-rose-400"
              >
                Back to booth
              </button>
            </>
          ) : (
            <p className="animate-pulse">
              {booth.exchangeStatus === "sending"
                ? "Got your shot! Sending it over…"
                : "Waiting for your partner's photo…"}
            </p>
          )}
        </div>
      )}

      {booth.phase === "done" && booth.strip && (
        <div className="flex flex-col items-center gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={booth.strip}
            alt="Your photo strip"
            className="w-56 rounded-lg shadow-2xl"
          />
          <div className="flex gap-3">
            <a
              href={booth.strip}
              download={`two-booth-${new Date().toISOString().slice(0, 10)}.jpg`}
              className="rounded-full bg-rose-500 px-6 py-2.5 font-medium text-white shadow-lg shadow-rose-500/25 hover:bg-rose-400"
            >
              Download strip
            </a>
            <button
              onClick={() => booth.setReady(true)}
              disabled={!booth.partnerPresent || webcam.status !== "active"}
              className="rounded-full bg-white/10 px-6 py-2.5 text-white/80 hover:bg-white/20 disabled:opacity-40"
            >
              Go again
            </button>
          </div>
          {!booth.partnerPresent && (
            <p className="text-xs text-white/40">
              Your partner left — the strip is still yours to keep.
            </p>
          )}
        </div>
      )}
    </main>
  );
}

/* ---------- sub-components ---------- */

function renderBlockingPhase(phase: BoothPhase, retry: () => void) {
  const box = (emoji: string, title: string, body: string, action?: React.ReactNode) => (
    <main className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-5xl">{emoji}</p>
      <h1 className="text-2xl font-semibold">{title}</h1>
      <p className="max-w-sm text-white/60">{body}</p>
      {action}
      <Link href="/" className="text-sm text-rose-300 hover:text-rose-200">
        Start a new room →
      </Link>
    </main>
  );

  switch (phase) {
    case "checking":
    case "connecting":
      return (
        <main className="flex flex-1 items-center justify-center">
          <p className="animate-pulse text-white/50">Opening the booth…</p>
        </main>
      );
    case "invalid":
      return box(
        "🥀",
        "This room doesn't exist (anymore)",
        "Rooms expire after 24 hours, and mistyped links land here too."
      );
    case "unconfigured":
      return box(
        "🔧",
        "Deployment not configured",
        "NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY are missing from this deployment."
      );
    case "unreachable":
      return box(
        "😴",
        "The booth server isn't answering",
        "It may be waking up from a free-tier pause, or your connection dropped. Give it a minute.",
        <RetryButton onClick={retry} />
      );
    case "channel_error":
      return box(
        "📡",
        "Couldn't hold a realtime connection",
        "The realtime service may be at its free-tier connection limit right now. Photos need a live connection between you two.",
        <RetryButton onClick={retry} />
      );
    case "duplicate_tab":
      return box(
        "👯",
        "Room already open in another tab",
        "This booth is live in another tab of this browser — use that one so the pairing doesn't fight itself."
      );
    case "full":
      return box(
        "💕",
        "This booth is full",
        "Two-Booth rooms are a two-person moment. Ask your people to make you your own room!"
      );
    default:
      return null;
  }
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="rounded-full bg-rose-500 px-6 py-2.5 font-medium text-white hover:bg-rose-400"
    >
      Try again
    </button>
  );
}

function Banner({ tone, children }: { tone: "info" | "warn"; children: React.ReactNode }) {
  return (
    <div
      className={`rounded-xl px-4 py-2.5 text-sm ${
        tone === "warn"
          ? "bg-amber-500/15 text-amber-200"
          : "bg-white/8 text-white/80"
      }`}
    >
      {children}
    </div>
  );
}

function PartnerChip({
  present,
  ready,
  reconnecting,
  havePartner,
}: {
  present: boolean;
  ready: boolean;
  reconnecting: boolean;
  havePartner: boolean;
}) {
  let dot = "bg-white/25";
  let label = "waiting for partner";
  if (reconnecting) {
    dot = "bg-amber-400 animate-pulse";
    label = "partner reconnecting…";
  } else if (present && ready) {
    dot = "bg-emerald-400";
    label = "partner ready!";
  } else if (present) {
    dot = "bg-emerald-400/60";
    label = "partner here";
  } else if (havePartner) {
    dot = "bg-white/25";
    label = "partner away";
  }
  return (
    <span className="flex items-center gap-2 rounded-full bg-white/5 px-3 py-1.5 text-xs text-white/70">
      <span className={`h-2 w-2 rounded-full ${dot}`} />
      {label}
    </span>
  );
}

function SharePanel({ roomId }: { roomId: string }) {
  const [copied, setCopied] = useState(false);
  const [url, setUrl] = useState("");
  useEffect(() => {
    setUrl(`${window.location.origin}/room/${roomId}`);
  }, [roomId]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard blocked — the input below is selectable as a fallback
    }
  }

  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl bg-white/5 p-5 text-center">
      <p className="text-sm text-white/70">
        You&apos;re in! Send this link to your partner:
      </p>
      <div className="flex w-full gap-2">
        <input
          readOnly
          value={url}
          onFocus={(e) => e.target.select()}
          className="min-w-0 flex-1 rounded-lg bg-black/40 px-3 py-2 text-xs text-white/80 outline-none"
        />
        <button
          onClick={copy}
          className="shrink-0 rounded-lg bg-rose-500 px-4 py-2 text-sm font-medium text-white hover:bg-rose-400"
        >
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <p className="text-xs text-white/40">
        The booth starts once you&apos;re both here. Room expires in 24h.
      </p>
    </div>
  );
}
