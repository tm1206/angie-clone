"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createRoom } from "@/lib/rooms";

type CreateState =
  | { phase: "idle" }
  | { phase: "creating" }
  | { phase: "error"; message: string };

const ERROR_MESSAGES: Record<string, string> = {
  unconfigured:
    "This deployment is missing its Supabase configuration (NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY).",
  rate_limited:
    "Too many rooms are being created right now. Wait a minute and try again.",
  unreachable:
    "Couldn't reach the photobooth server. It may be waking up (free-tier projects pause after a week of inactivity) — try again in a minute.",
};

export default function Home() {
  const router = useRouter();
  const [state, setState] = useState<CreateState>({ phase: "idle" });

  async function handleCreate() {
    setState({ phase: "creating" });
    const result = await createRoom();
    if (result.status === "ok") {
      router.push(`/room/${result.room.id}`);
    } else {
      setState({ phase: "error", message: ERROR_MESSAGES[result.status] });
    }
  }

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-8 px-6 py-16 text-center">
      <div className="space-y-3">
        <p className="text-5xl" aria-hidden>
          📸
        </p>
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
          Two-Booth
        </h1>
        <p className="mx-auto max-w-md text-balance text-lg text-white/60">
          A photobooth for two places at once. Create a room, send the link to
          your favorite person, and take a photo strip together — no matter the
          distance.
        </p>
      </div>

      <button
        onClick={handleCreate}
        disabled={state.phase === "creating"}
        className="rounded-full bg-rose-500 px-8 py-3 text-lg font-medium text-white shadow-lg shadow-rose-500/25 transition hover:bg-rose-400 disabled:cursor-wait disabled:opacity-60"
      >
        {state.phase === "creating" ? "Setting up your room…" : "Create a room"}
      </button>

      {state.phase === "error" && (
        <p className="max-w-md text-sm text-amber-300/90">{state.message}</p>
      )}

      <ol className="mx-auto max-w-sm space-y-1.5 text-sm text-white/40">
        <li>1. Create a room and share the link</li>
        <li>2. Both allow camera access and hit “I’m ready”</li>
        <li>3. One countdown, two cameras, one photo strip</li>
      </ol>

      <p className="text-xs text-white/25">
        Rooms hold exactly two people and expire after 24 hours. Photos never
        touch a server — they go straight between your browsers.
      </p>
    </main>
  );
}
