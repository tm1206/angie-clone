"use client";

import { useEffect, useState } from "react";

/**
 * 3·2·1 overlay driven by the shared shutter timestamp (already converted
 * to this device's clock), not by an independent interval — so what's on
 * screen tracks the actual synced shutter moment.
 */
export function CountdownOverlay({ shutterAt }: { shutterAt: number }) {
  const [label, setLabel] = useState<string>("");

  useEffect(() => {
    let raf: number;
    const tick = () => {
      const remaining = shutterAt - Date.now();
      if (remaining <= 0) {
        setLabel("📸");
        return;
      }
      setLabel(remaining > 3000 ? "get ready…" : String(Math.ceil(remaining / 1000)));
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [shutterAt]);

  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/30">
      <span
        key={label}
        className="animate-[pop_0.4s_ease-out] text-7xl font-bold text-white drop-shadow-lg"
        style={{ textShadow: "0 2px 24px rgba(0,0,0,0.6)" }}
      >
        {label}
      </span>
    </div>
  );
}
