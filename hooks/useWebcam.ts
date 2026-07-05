"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type WebcamStatus =
  | "idle"
  | "requesting"
  | "active"
  | "denied"
  | "unavailable" // no camera at all
  | "busy" // camera exists but is in use / unreadable
  | "error"; // stream died after starting

export type Facing = "user" | "environment";

/**
 * Camera lifecycle: request, attach to a <video>, flip between front/back
 * on mobile, and detect the stream dying mid-session (unplugged, OS
 * revoked, another app grabbed it) via track.onended.
 */
export function useWebcam(onStreamLost?: () => void) {
  const [status, setStatus] = useState<WebcamStatus>("idle");
  const [facing, setFacing] = useState<Facing>("user");
  const [canFlip, setCanFlip] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const onLostRef = useRef(onStreamLost);
  useEffect(() => {
    onLostRef.current = onStreamLost;
  }, [onStreamLost]);
  const generation = useRef(0);

  const stop = useCallback(() => {
    generation.current++;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const start = useCallback(
    async (wantFacing: Facing = "user") => {
      const gen = ++generation.current;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      setStatus("requesting");
      setFacing(wantFacing);

      const attempts: MediaStreamConstraints[] = [
        {
          video: {
            facingMode: wantFacing,
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        },
        // fallback: drop all constraints (desktop cameras often reject
        // facingMode; better any camera than none)
        { video: true, audio: false },
      ];

      let lastErr: unknown;
      for (const constraints of attempts) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia(constraints);
          if (gen !== generation.current) {
            // a newer start()/stop() superseded this request
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          streamRef.current = stream;
          const track = stream.getVideoTracks()[0];
          if (track) {
            track.onended = () => {
              if (gen !== generation.current) return;
              setStatus("error");
              onLostRef.current?.();
            };
          }
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            videoRef.current.play().catch(() => {
              // autoplay of a muted local stream basically never fails;
              // if it does the user can tap the video (playsInline+muted set)
            });
          }
          setStatus("active");
          // flip button only when there are ≥2 cameras (labels are only
          // populated post-permission, which is why this runs here)
          try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            setCanFlip(devices.filter((d) => d.kind === "videoinput").length > 1);
          } catch {
            setCanFlip(false);
          }
          return;
        } catch (err) {
          lastErr = err;
          if (err instanceof DOMException && err.name === "NotAllowedError") {
            break; // no point retrying with looser constraints
          }
        }
      }
      if (gen !== generation.current) return;
      if (lastErr instanceof DOMException) {
        if (lastErr.name === "NotAllowedError") setStatus("denied");
        else if (lastErr.name === "NotFoundError") setStatus("unavailable");
        else setStatus("busy");
      } else {
        setStatus("busy");
      }
    },
    []
  );

  const flip = useCallback(() => {
    void start(facing === "user" ? "environment" : "user");
  }, [facing, start]);

  // re-attach if the <video> mounts after the stream arrived
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (el && streamRef.current && el.srcObject !== streamRef.current) {
      el.srcObject = streamRef.current;
      el.play().catch(() => {});
    }
  }, []);

  const getVideo = useCallback(() => videoRef.current, []);

  useEffect(() => stop, [stop]);

  return { status, facing, canFlip, start, stop, flip, attachVideo, getVideo };
}
