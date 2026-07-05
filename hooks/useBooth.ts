"use client";

import { useEffect, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase";
import { getRoom } from "@/lib/rooms";
import {
  ABORT_NOTICES,
  COUNTDOWN_LEAD_MS,
  MIN_LEAD_MS,
  sortMetas,
  type AbortReason,
  type BoothMessage,
  type ClientId,
  type PresenceMeta,
} from "@/lib/protocol";
import { ClockSync } from "@/lib/clockSync";
import {
  CHUNK_SPACING_MS,
  chunkFrame,
  compressFrame,
  FrameReassembler,
  grabFrame,
} from "@/lib/capture";
import { composeStrip } from "@/lib/composite";
import { cacheFrame, getClientId, readCachedFrame } from "@/lib/session";

export type BoothPhase =
  | "checking" // validating the room id against Postgres
  | "invalid" // unknown or expired room
  | "unconfigured" // missing Supabase env vars
  | "unreachable" // DB call failed/timed out (network or paused project)
  | "connecting" // subscribing to the realtime channel
  | "channel_error" // repeated subscribe failures (e.g. connection cap)
  | "duplicate_tab" // this room is already open in another tab of this browser
  | "full" // two other people already hold the room
  | "waiting" // in the room alone
  | "paired" // both present, pre-countdown
  | "countdown" // shutter scheduled
  | "exchanging" // captured; swapping frames
  | "done"; // strip composed

export type ExchangeStatus = "sending" | "waiting_partner" | "failed" | null;

export interface BoothState {
  phase: BoothPhase;
  meReady: boolean;
  partnerPresent: boolean;
  partnerReady: boolean;
  partnerReconnecting: boolean;
  isLeader: boolean;
  notice: string | null;
  /** Local-clock ms of the scheduled shutter (for the countdown overlay). */
  shutterAt: number | null;
  myFrame: string | null;
  strip: string | null;
  exchangeStatus: ExchangeStatus;
  /** >0 while the realtime connection is being re-established. */
  reconnectAttempt: number;
}

export interface BoothActions {
  setReady: (ready: boolean) => void;
  cancelCountdown: () => void;
  retake: () => void;
  retryConnect: () => void;
}

const INITIAL: BoothState = {
  phase: "checking",
  meReady: false,
  partnerPresent: false,
  partnerReady: false,
  partnerReconnecting: false,
  isLeader: false,
  notice: null,
  shutterAt: null,
  myFrame: null,
  strip: null,
  exchangeStatus: null,
  reconnectAttempt: 0,
};

const PAIR_GRACE_MS = 12_000; // partner may be refreshing — hold their seat
const EXCHANGE_GRACE_MS = 25_000; // longer: they may reload and re-serve from cache
const FRAME_REQUEST_INTERVAL_MS = 8_000;
const FRAME_REQUEST_MAX = 3;
const MAX_RECONNECT_ATTEMPTS = 6;

interface ActiveCapture {
  captureId: string;
  /** Shutter time converted to *this* client's clock. */
  shutterLocal: number;
  /** True between sending countdown_start and receiving our own echo —
   * blocks double-starts while proving the channel round-trips. */
  pending: boolean;
  fired: boolean;
  timer?: ReturnType<typeof setTimeout>;
  backupTimer?: ReturnType<typeof setTimeout>;
  raf?: number;
  echoTimer?: ReturnType<typeof setTimeout>;
}

interface FrameRecord {
  captureId: string;
  dataUrl: string;
}

interface BoothBag {
  myId: ClientId;
  meta: PresenceMeta;
  channel: RealtimeChannel | null;
  subscribed: boolean;
  phase: BoothPhase;
  notice: string | null;
  noticeTimer?: ReturnType<typeof setTimeout>;
  partnerId: ClientId | null;
  partnerReady: boolean;
  partnerPresent: boolean;
  /** joinedAt of the partner's current session; a change means they
   * reloaded (same clientId, fresh state). */
  partnerJoinedAt: number | null;
  leaderId: ClientId | null;
  graceTimer?: ReturnType<typeof setTimeout>;
  abortDebounce?: ReturnType<typeof setTimeout>;
  clock: ClockSync;
  pingTimer?: ReturnType<typeof setTimeout>;
  active: ActiveCapture | null;
  reassembler: FrameReassembler;
  myFrame: FrameRecord | null;
  partnerFrame: FrameRecord | null;
  strip: string | null;
  exchangeStatus: ExchangeStatus;
  requestTimer?: ReturnType<typeof setTimeout>;
  requestCount: number;
  resending: boolean;
  recoveryTried: boolean;
  reconnectAttempt: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  disposed: boolean;
}

export function useBooth(
  roomId: string,
  getVideo: () => HTMLVideoElement | null
): BoothState & BoothActions {
  const [ui, setUi] = useState<BoothState>(INITIAL);

  const actionsRef = useRef<BoothActions>({
    setReady: () => {},
    cancelCountdown: () => {},
    retake: () => {},
    retryConnect: () => {},
  });

  // Tolerate an unstable getVideo identity (e.g. an inline arrow): the
  // engine reads through this ref, so only roomId can restart it.
  const getVideoRef = useRef(getVideo);
  useEffect(() => {
    getVideoRef.current = getVideo;
  }, [getVideo]);

  useEffect(() => {
    const myId = getClientId(roomId);
    // All protocol state lives in one mutable bag so broadcast/presence
    // handlers never see stale closures; render() snapshots it into React.
    const s: BoothBag = {
      myId,
      meta: {
        clientId: myId,
        joinedAt: Date.now(),
        ready: false,
        pairedWith: null,
      },
      channel: null,
      subscribed: false,
      phase: "checking",
      notice: null,
      partnerId: null,
      partnerReady: false,
      partnerPresent: false,
      partnerJoinedAt: null,
      leaderId: null,
      clock: new ClockSync(),
      active: null,
      reassembler: new FrameReassembler(),
      myFrame: null,
      partnerFrame: null,
      strip: null,
      exchangeStatus: null,
      requestCount: 0,
      resending: false,
      recoveryTried: false,
      reconnectAttempt: 0,
      disposed: false,
    };

    const render = () => {
      if (s.disposed) return;
      setUi({
        phase: s.phase,
        meReady: s.meta.ready,
        partnerPresent: s.partnerPresent,
        partnerReady: s.partnerReady,
        partnerReconnecting: s.graceTimer !== undefined,
        isLeader: s.leaderId === s.myId,
        notice: s.notice,
        shutterAt: s.active && !s.active.pending ? s.active.shutterLocal : null,
        myFrame: s.myFrame?.dataUrl ?? null,
        strip: s.strip,
        exchangeStatus: s.exchangeStatus,
        reconnectAttempt: s.reconnectAttempt,
      });
    };

    const setNotice = (text: string | null) => {
      if (s.noticeTimer) clearTimeout(s.noticeTimer);
      s.notice = text;
      if (text) {
        s.noticeTimer = setTimeout(() => {
          s.notice = null;
          render();
        }, 7000);
      }
    };

    const send = (payload: BoothMessage) =>
      s.channel?.send({ type: "broadcast", event: "msg", payload }) ??
      Promise.resolve("error" as const);

    const track = () => {
      if (s.subscribed) void s.channel?.track({ ...s.meta });
    };

    // ---- countdown ------------------------------------------------------

    const cancelCountdownTimers = (a: ActiveCapture) => {
      if (a.timer) clearTimeout(a.timer);
      if (a.backupTimer) clearTimeout(a.backupTimer);
      if (a.echoTimer) clearTimeout(a.echoTimer);
      if (a.raf) cancelAnimationFrame(a.raf);
    };

    const clearActive = () => {
      if (s.active) cancelCountdownTimers(s.active);
      s.active = null;
    };

    /** Common local teardown for any pre-shutter abort. */
    const abortLocal = (reason: AbortReason) => {
      clearActive();
      s.meta.ready = false;
      track();
      if (s.phase === "countdown") s.phase = s.partnerPresent ? "paired" : "waiting";
      setNotice(ABORT_NOTICES[reason]);
      render();
    };

    const sendAbort = (captureId: string, reason: AbortReason) => {
      void send({ type: "abort", from: s.myId, captureId, reason });
    };

    const maybeStartCountdown = () => {
      if (
        s.leaderId !== s.myId ||
        !s.partnerId ||
        !s.partnerPresent ||
        !s.meta.ready ||
        !s.partnerReady ||
        s.active ||
        !s.subscribed ||
        (s.phase !== "paired" && s.phase !== "done")
      ) {
        return;
      }
      const captureId = crypto.randomUUID();
      const startAt = Date.now() + COUNTDOWN_LEAD_MS;
      const active: ActiveCapture = {
        captureId,
        shutterLocal: startAt,
        pending: true,
        fired: false,
      };
      s.active = active;
      // If our own echo never arrives the channel is sick — release the
      // lock so a later ready-check can retry.
      active.echoTimer = setTimeout(() => {
        if (s.active === active && active.pending) {
          s.active = null;
          setNotice("Connection hiccup — couldn't start the countdown. Try again!");
          render();
        }
      }, 3000);
      void send({ type: "countdown_start", from: s.myId, captureId, startAt }).then(
        (res) => {
          if (res !== "ok" && s.active === active && active.pending) {
            clearTimeout(active.echoTimer);
            s.active = null;
            setNotice("Network hiccup — try hitting ready again.");
            render();
          }
        }
      );
    };

    const beginCountdown = (a: ActiveCapture) => {
      a.pending = false;
      if (a.echoTimer) clearTimeout(a.echoTimer);
      s.phase = "countdown";
      // Discard any previous shot's leftovers.
      s.strip = null;
      s.myFrame = null;
      s.partnerFrame = null;
      s.exchangeStatus = null;
      stopRequestTimer();
      setNotice(null);

      // rAF gives ~frame-accurate firing in a foreground tab; the backup
      // timeout still fires (coarsely) if the tab is throttled.
      const spin = () => {
        if (a.fired || s.active !== a) return;
        if (Date.now() >= a.shutterLocal) {
          fireShutter(a);
        } else {
          a.raf = requestAnimationFrame(spin);
        }
      };
      a.timer = setTimeout(() => spin(), Math.max(0, a.shutterLocal - Date.now() - 80));
      a.backupTimer = setTimeout(
        () => fireShutter(a),
        Math.max(0, a.shutterLocal - Date.now()) + 40
      );
      render();
    };

    const handleCountdownStart = (msg: {
      from: ClientId;
      captureId: string;
      startAt: number;
    }) => {
      // Our own echo confirms the round-trip: start for real.
      if (msg.from === s.myId) {
        if (s.active?.captureId === msg.captureId && s.active.pending) {
          beginCountdown(s.active);
        }
        return;
      }
      if (msg.from !== s.partnerId) return; // stranger / stale sender
      if (s.active?.captureId === msg.captureId) return; // duplicate
      if (!s.meta.ready) {
        // We un-readied between the leader's decision and delivery.
        sendAbort(msg.captureId, "not_ready");
        return;
      }
      // Convert the leader-clock timestamp into our clock.
      const shutterLocal = msg.startAt - s.clock.offset;
      if (shutterLocal - Date.now() < MIN_LEAD_MS) {
        sendAbort(msg.captureId, "too_late");
        abortLocal("too_late");
        return;
      }
      clearActive(); // replace any stale attempt
      const active: ActiveCapture = {
        captureId: msg.captureId,
        shutterLocal,
        pending: true,
        fired: false,
      };
      s.active = active;
      beginCountdown(active);
    };

    // ---- capture & exchange ---------------------------------------------

    const fireShutter = (a: ActiveCapture) => {
      if (a.fired || s.active !== a) return;
      a.fired = true;
      cancelCountdownTimers(a);

      const video = getVideoRef.current();
      const canvas = video ? grabFrame(video) : null;
      if (!canvas) {
        void send({ type: "capture_failed", from: s.myId, captureId: a.captureId });
        clearActive();
        s.meta.ready = false;
        track();
        s.phase = s.partnerPresent ? "paired" : "waiting";
        setNotice("Your camera couldn't capture a frame. Check it and try again!");
        render();
        return;
      }

      const dataUrl = compressFrame(canvas);
      s.myFrame = { captureId: a.captureId, dataUrl };
      cacheFrame(roomId, { captureId: a.captureId, dataUrl, at: Date.now() });
      s.meta.ready = false;
      track();
      s.phase = "exchanging";
      s.exchangeStatus = "sending";
      render();

      void sendFrame(a.captureId, dataUrl).then(() => {
        if (s.disposed || s.myFrame?.captureId !== a.captureId) return;
        if (s.exchangeStatus === "sending") {
          s.exchangeStatus = s.partnerFrame?.captureId === a.captureId ? null : "waiting_partner";
          render();
        }
        maybeFinish(a.captureId);
        startRequestTimer(a.captureId);
      });
    };

    const sendFrame = async (captureId: string, dataUrl: string) => {
      const chunks = chunkFrame(dataUrl);
      for (let seq = 0; seq < chunks.length; seq++) {
        await send({
          type: "frame_chunk",
          from: s.myId,
          captureId,
          seq,
          total: chunks.length,
          data: chunks[seq],
        });
        await new Promise((r) => setTimeout(r, CHUNK_SPACING_MS));
        if (s.disposed) return;
      }
    };

    const stopRequestTimer = () => {
      if (s.requestTimer) clearTimeout(s.requestTimer);
      s.requestTimer = undefined;
      s.requestCount = 0;
    };

    /** While we hold our frame but not the partner's, periodically ask them
     * to (re)send. Covers lost chunks and partners who refreshed. */
    const startRequestTimer = (captureId: string) => {
      stopRequestTimer();
      const tick = () => {
        if (s.disposed || s.myFrame?.captureId !== captureId) return;
        if (s.partnerFrame?.captureId === captureId) return;
        if (s.requestCount >= FRAME_REQUEST_MAX) {
          // Only alarm the user if they're actually waiting on a strip;
          // post-refresh recovery attempts should give up silently.
          if (s.phase === "exchanging") {
            s.exchangeStatus = "failed";
            setNotice("Couldn't receive your partner's photo. You can retake!");
            render();
          }
          return;
        }
        s.requestCount++;
        void send({ type: "frame_request", from: s.myId, captureId });
        s.requestTimer = setTimeout(tick, FRAME_REQUEST_INTERVAL_MS);
      };
      s.requestTimer = setTimeout(tick, FRAME_REQUEST_INTERVAL_MS);
    };

    const maybeFinish = (captureId: string) => {
      if (
        s.myFrame?.captureId !== captureId ||
        s.partnerFrame?.captureId !== captureId ||
        s.strip
      ) {
        return;
      }
      // Canonical order (leader first) → both sides render identical strips.
      const mineFirst = s.leaderId === s.myId;
      const frames: [string, string] = mineFirst
        ? [s.myFrame.dataUrl, s.partnerFrame.dataUrl]
        : [s.partnerFrame.dataUrl, s.myFrame.dataUrl];
      void composeStrip(frames, new Date()).then(
        (strip) => {
          if (s.disposed || s.myFrame?.captureId !== captureId) return;
          s.strip = strip;
          s.phase = "done";
          s.exchangeStatus = null;
          clearActive();
          stopRequestTimer();
          setNotice(null);
          render();
        },
        () => {
          s.exchangeStatus = "failed";
          setNotice("Couldn't build the photo strip from the received image.");
          render();
        }
      );
    };

    const gotPartnerFrame = (captureId: string, dataUrl: string) => {
      s.partnerFrame = { captureId, dataUrl };
      if (s.exchangeStatus === "waiting_partner") s.exchangeStatus = null;
      maybeFinish(captureId);
      render();
    };

    // ---- clock sync -------------------------------------------------------

    const stopPings = () => {
      if (s.pingTimer) clearTimeout(s.pingTimer);
      s.pingTimer = undefined;
    };

    const startPings = () => {
      stopPings();
      let burst = 5;
      const ping = () => {
        if (s.disposed || !s.partnerId || !s.subscribed) return;
        void send({
          type: "clock_ping",
          from: s.myId,
          to: s.partnerId,
          pingId: crypto.randomUUID(),
          t0: Date.now(),
        });
        burst--;
        s.pingTimer = setTimeout(ping, burst > 0 ? 400 : 8000);
      };
      ping();
    };

    // ---- presence / pairing ---------------------------------------------

    const clearGrace = () => {
      if (s.graceTimer) clearTimeout(s.graceTimer);
      s.graceTimer = undefined;
    };

    const dropPartner = () => {
      clearGrace();
      stopPings();
      s.partnerId = null;
      s.partnerReady = false;
      s.partnerPresent = false;
      s.partnerJoinedAt = null;
      s.clock.reset();
      s.meta.pairedWith = null;
      if (s.meta.ready) s.meta.ready = false;
      track();
      if (s.phase === "paired" || s.phase === "countdown") s.phase = "waiting";
      if (s.phase === "exchanging") {
        s.exchangeStatus = "failed";
        s.phase = "waiting";
        setNotice("Your partner left before their photo arrived.");
      }
      render();
    };

    const onPartnerMissing = () => {
      s.partnerPresent = false;
      s.partnerReady = false;
      if (s.active && !s.active.fired && !s.abortDebounce) {
        // Can't have a synced shutter with half a pair — but a presence
        // UPDATE can arrive as leave+join back to back, so debounce briefly
        // instead of aborting on the first missing sync.
        s.abortDebounce = setTimeout(() => {
          s.abortDebounce = undefined;
          if (s.active && !s.active.fired && !s.partnerPresent) {
            abortLocal("partner_left");
          }
        }, 500);
      }
      if (!s.graceTimer) {
        const graceMs = s.phase === "exchanging" ? EXCHANGE_GRACE_MS : PAIR_GRACE_MS;
        s.graceTimer = setTimeout(() => {
          s.graceTimer = undefined;
          dropPartner();
        }, graceMs);
      }
      render();
    };

    const onPresenceSync = () => {
      if (!s.channel || s.disposed) return;
      const state = s.channel.presenceState<PresenceMeta>();

      const myEntries = state[s.myId] ?? [];
      if (myEntries.length > 1) {
        // sessionStorage was cloned via tab-duplicate: same identity twice.
        // Only the NEWER tab backs off, so duplicating a tab can't kick the
        // original out of the booth.
        const oldest = Math.min(...myEntries.map((e) => e.joinedAt));
        if (s.meta.joinedAt > oldest) {
          s.phase = "duplicate_tab";
          void s.channel.untrack();
          render();
          return;
        }
      }

      // Take the LAST meta per key: Phoenix appends the newest join at the
      // end, and some server/client combinations briefly leave a stale meta
      // behind on presence updates — the newest one is the truth.
      const metas: PresenceMeta[] = Object.values(state)
        .map((entries) => entries[entries.length - 1])
        .filter(Boolean)
        .map((m) => ({
          clientId: m.clientId,
          joinedAt: m.joinedAt,
          ready: m.ready,
          pairedWith: m.pairedWith,
        }));
      // Our own track may not have round-tripped yet — evaluate as if it had.
      if (!metas.some((m) => m.clientId === s.myId)) metas.push({ ...s.meta });

      const others = metas.filter((m) => m.clientId !== s.myId);

      if (!s.partnerId) {
        // A locked pair that doesn't include us means the room is taken,
        // regardless of how clock skew would sort us.
        const locked = others.find(
          (m) => m.pairedWith !== null && m.pairedWith !== s.myId
        );
        const sorted = sortMetas(metas);
        const firstTwo = sorted.slice(0, 2).map((m) => m.clientId);
        if (locked || !firstTwo.includes(s.myId)) {
          if (s.phase !== "full") {
            s.phase = "full";
            void s.channel.untrack();
            render();
          }
          return;
        }
        if (s.phase === "full") {
          // A seat opened up — rejoin presence and fall through.
          s.phase = "connecting";
          track();
        }
        const partnerMeta = sorted
          .slice(0, 2)
          .find((m) => m.clientId !== s.myId);
        if (partnerMeta) {
          s.partnerId = partnerMeta.clientId;
          s.meta.pairedWith = s.partnerId;
          track();
          startPings();
        }
      }

      if (s.partnerId) {
        const partnerMeta = others.find((m) => m.clientId === s.partnerId);
        if (!partnerMeta) {
          onPartnerMissing();
          return;
        }
        const returned = !s.partnerPresent;
        clearGrace();
        if (s.abortDebounce) {
          clearTimeout(s.abortDebounce);
          s.abortDebounce = undefined;
        }
        // Same clientId but a new joinedAt = the partner reloaded. Their
        // countdown/ready state is gone even though presence barely
        // blipped, so treat an in-flight countdown as broken.
        if (
          s.partnerJoinedAt !== null &&
          s.partnerJoinedAt !== partnerMeta.joinedAt &&
          s.active &&
          !s.active.fired
        ) {
          abortLocal("partner_left");
        }
        s.partnerJoinedAt = partnerMeta.joinedAt;
        s.partnerPresent = true;
        s.partnerReady = partnerMeta.ready;
        if (returned && s.clock.sampleCount === 0) startPings();

        const pair = sortMetas([{ ...s.meta }, partnerMeta]);
        s.leaderId = pair[0].clientId;

        if (s.phase === "waiting" || s.phase === "connecting") s.phase = "paired";
        maybeStartCountdown();
        attemptRecovery();
      } else if (s.phase === "connecting" || s.phase === "checking") {
        s.phase = "waiting";
      }
      render();
    };

    /** After a refresh mid-exchange, our shot survives in sessionStorage;
     * ask the partner to re-serve theirs so the strip can still complete. */
    const attemptRecovery = () => {
      if (s.recoveryTried || s.strip || s.myFrame) return;
      s.recoveryTried = true;
      const cached = readCachedFrame(roomId);
      if (!cached) return;
      s.myFrame = { captureId: cached.captureId, dataUrl: cached.dataUrl };
      void send({ type: "frame_request", from: s.myId, captureId: cached.captureId });
      startRequestTimer(cached.captureId);
    };

    // ---- broadcast dispatch ----------------------------------------------

    const onMessage = (msg: BoothMessage) => {
      if (s.disposed) return;
      switch (msg.type) {
        case "clock_ping": {
          if (msg.to !== s.myId || msg.from !== s.partnerId) return;
          const t1 = Date.now();
          void send({
            type: "clock_pong",
            from: s.myId,
            to: msg.from,
            pingId: msg.pingId,
            t0: msg.t0,
            t1,
            t2: Date.now(),
          });
          return;
        }
        case "clock_pong": {
          if (msg.to !== s.myId) return;
          s.clock.addSample(msg.t0, msg.t1, msg.t2, Date.now());
          return;
        }
        case "countdown_start":
          handleCountdownStart(msg);
          return;
        case "abort": {
          if (msg.from === s.myId) return;
          if (s.active && s.active.captureId === msg.captureId && !s.active.fired) {
            abortLocal(msg.reason);
          }
          return;
        }
        case "capture_failed": {
          if (msg.from !== s.partnerId) return;
          // Their side failed at (or after) the shutter — a half-strip is
          // no strip, so discard ours and reset to paired.
          if (
            s.active?.captureId === msg.captureId ||
            s.myFrame?.captureId === msg.captureId
          ) {
            clearActive();
            stopRequestTimer();
            if (s.myFrame?.captureId === msg.captureId) s.myFrame = null;
            s.exchangeStatus = null;
            s.meta.ready = false;
            track();
            s.phase = s.partnerPresent ? "paired" : "waiting";
            setNotice("Your partner's camera failed during capture. Try again!");
            render();
          }
          return;
        }
        case "frame_chunk": {
          if (msg.from !== s.partnerId) return;
          const full = s.reassembler.add(
            `${msg.captureId}:${msg.from}`,
            msg.seq,
            msg.total,
            msg.data
          );
          if (full) gotPartnerFrame(msg.captureId, full);
          return;
        }
        case "frame_request": {
          if (msg.from !== s.partnerId || s.resending) return;
          const mine =
            s.myFrame?.captureId === msg.captureId
              ? s.myFrame
              : (() => {
                  const cached = readCachedFrame(roomId);
                  return cached?.captureId === msg.captureId
                    ? { captureId: cached.captureId, dataUrl: cached.dataUrl }
                    : null;
                })();
          if (!mine) return;
          s.resending = true;
          void sendFrame(mine.captureId, mine.dataUrl).finally(() => {
            s.resending = false;
          });
          return;
        }
      }
    };

    // ---- connection lifecycle --------------------------------------------

    const connect = () => {
      const supabase = getSupabase();
      if (!supabase) return;
      s.phase = s.phase === "checking" ? "connecting" : s.phase;
      render();

      const channel = supabase.channel(`booth:${roomId}`, {
        config: {
          presence: { key: s.myId },
          // self-echo gives the leader one shared code path for countdown
          // start AND proves the message actually round-tripped; ack lets
          // sends report failure instead of vanishing.
          broadcast: { self: true, ack: true },
        },
      });
      s.channel = channel;

      channel.on("presence", { event: "sync" }, onPresenceSync);
      channel.on("broadcast", { event: "msg" }, ({ payload }) =>
        onMessage(payload as BoothMessage)
      );

      channel.subscribe((status) => {
        if (s.disposed) return;
        if (status === "SUBSCRIBED") {
          s.subscribed = true;
          s.reconnectAttempt = 0;
          if (s.phase === "connecting" && !s.partnerId) s.phase = "waiting";
          // (Re)announce ourselves — after a reconnect the server may have
          // expired our old presence.
          track();
          render();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          s.subscribed = false;
          scheduleReconnect();
        }
      });
    };

    const scheduleReconnect = () => {
      if (s.reconnectTimer || s.disposed) return;
      // A countdown can't survive a connection loss safely.
      if (s.active && !s.active.fired) {
        abortLocal("user_cancelled");
        setNotice("Connection lost — countdown cancelled.");
      }
      s.reconnectAttempt++;
      if (s.reconnectAttempt > MAX_RECONNECT_ATTEMPTS) {
        s.phase = "channel_error";
        render();
        return;
      }
      const delay = Math.min(15_000, 500 * 2 ** s.reconnectAttempt) + Math.random() * 500;
      render();
      s.reconnectTimer = setTimeout(() => {
        s.reconnectTimer = undefined;
        if (s.disposed) return;
        const supabase = getSupabase();
        if (s.channel && supabase) void supabase.removeChannel(s.channel);
        s.channel = null;
        connect();
      }, delay);
    };

    // ---- boot -------------------------------------------------------------

    void (async () => {
      const supabase = getSupabase();
      if (!supabase) {
        s.phase = "unconfigured";
        render();
        return;
      }
      const result = await getRoom(roomId);
      if (s.disposed) return;
      if (result.status === "not_found") {
        s.phase = "invalid";
        render();
        return;
      }
      if (result.status !== "ok") {
        s.phase = "unreachable";
        render();
        return;
      }
      connect();
    })();

    // ---- actions (stashed on the state bag so the stable callbacks below
    // can reach the current closure) ---------------------------------------

    actionsRef.current = {
      setReady: (ready: boolean) => {
        if (s.phase !== "paired" && !(s.phase === "done" && ready)) return;
        if (s.meta.ready === ready) return;
        if (ready && s.phase === "done") {
          // "Go again" straight from the result screen.
          s.strip = null;
          s.myFrame = null;
          s.partnerFrame = null;
          s.phase = "paired";
        }
        s.meta.ready = ready;
        track();
        setNotice(null);
        maybeStartCountdown();
        render();
      },
      cancelCountdown: () => {
        if (s.active && !s.active.fired) {
          sendAbort(s.active.captureId, "user_cancelled");
          abortLocal("user_cancelled");
        }
      },
      retake: () => {
        s.strip = null;
        s.myFrame = null;
        s.partnerFrame = null;
        s.exchangeStatus = null;
        stopRequestTimer();
        clearActive();
        s.meta.ready = false;
        track();
        s.phase = s.partnerPresent ? "paired" : "waiting";
        setNotice(null);
        render();
      },
      retryConnect: () => {
        s.reconnectAttempt = 0;
        s.phase = "connecting";
        render();
        const supabase = getSupabase();
        if (s.channel && supabase) void supabase.removeChannel(s.channel);
        s.channel = null;
        connect();
      },
    };

    return () => {
      s.disposed = true;
      clearActive();
      clearGrace();
      stopPings();
      stopRequestTimer();
      if (s.noticeTimer) clearTimeout(s.noticeTimer);
      if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
      if (s.abortDebounce) clearTimeout(s.abortDebounce);
      const supabase = getSupabase();
      if (s.channel && supabase) void supabase.removeChannel(s.channel);
      s.channel = null;
    };
    // Only a room change tears the whole engine down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  return {
    ...ui,
    setReady: (r) => actionsRef.current.setReady(r),
    cancelCountdown: () => actionsRef.current.cancelCountdown(),
    retake: () => actionsRef.current.retake(),
    retryConnect: () => actionsRef.current.retryConnect(),
  };
}
