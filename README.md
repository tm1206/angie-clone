# Two-Booth 📸

A synced photobooth for long-distance couples. Share a room link, both allow
your cameras, hit ready — one shared 3·2·1 countdown fires on both devices at
the same moment, each side captures its own webcam frame, and both browsers
assemble the identical photo strip. No accounts, no uploads: photos travel
directly between the two browsers over a realtime channel.

## Stack

- **Next.js (App Router) + TypeScript + Tailwind** — the whole app is
  client-rendered; there are zero custom serverless functions.
- **Supabase** — Postgres holds room metadata only; Realtime Presence +
  Broadcast carry everything live (membership, readiness, countdown,
  clock-sync pings, and the captured frames themselves).

## Setup

1. Create a (free) Supabase project.
2. In the SQL editor, run [`supabase/migrations/0001_rooms.sql`](supabase/migrations/0001_rooms.sql).
3. Set env vars (locally in `.env.local`, or in your Vercel project):

   ```
   NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon key>
   ```

4. `npm install && npm run dev` — or deploy to Vercel as-is.

`npm test` runs the protocol test suite: real instances of the sync engine
talking over an in-memory fake of Supabase Realtime, covering the handshake,
aborts, disconnects, and frame exchange.

`npm run test:e2e` goes further: it boots the actual app plus a local mock
Supabase server that speaks the real Phoenix wire protocol (REST RPCs,
presence, binary broadcast frames), then drives two headless Chromium
browsers with fake webcams through the entire flow — create → share → pair →
ready → synced countdown → capture → identical strips on both sides — plus
third-client rejection and refresh-mid-countdown recovery. No cloud
credentials needed.

## How it works / design notes

### Sync correctness

- One Realtime channel per room. **Presence is the source of truth** for
  who's in the room and who's ready — it re-syncs automatically after
  refreshes and reconnects, so nobody can miss state the way a missed
  broadcast would.
- The two participants are chosen by a **deterministic ordering** (join
  time, then client id) computed identically by every client from identical
  presence payloads — so both sides always agree on who the two participants
  are and which one is the *leader*, with no election traffic. Once paired,
  each client publishes `pairedWith` in its presence meta, which locks the
  room against latecomers even if their skewed clock would sort them early.
- Only the leader schedules a shot: when presence shows both ready, it
  broadcasts `countdown_start` with a shared shutter timestamp and a fresh
  `captureId`. Every subsequent message (abort, frames, failure) carries the
  `captureId`, making duplicates and stragglers from cancelled attempts
  harmless. The leader acts on its own **echoed** broadcast (same code path
  as the follower), which doubles as proof the message round-tripped.
- The shutter moment is a **single shared timestamp, not parallel timers**.
  Device clocks routinely disagree by seconds, so peers continuously
  estimate their clock offset NTP-style over broadcast ping/pong (median of
  the lowest-RTT samples) and convert the leader's timestamp into local
  time. If the message arrives with too little lead left, the receiver
  aborts rather than firing a desynced shutter.
- Refresh mid-countdown: identity lives in `sessionStorage`, so the same tab
  rejoins as the same client; the survivor sees the presence drop, aborts
  the countdown deterministically, and holds the seat through a grace window
  until the partner re-pairs. A third device meanwhile sees "room full".
- Partner disconnects are handled per-phase: countdown → abort; exchange →
  long grace (they may reload and re-serve their frame from cache); done →
  the strip stays yours.

### Capture reliability

- The camera is required to participate: "ready" is gated on an active
  stream, permission denial / no camera / camera-in-use each get their own
  recovery UI, and `track.onended` (camera unplugged, OS revoked) drops
  readiness or cancels the countdown.
- Mobile users get a front/back flip button (rendered only when >1 camera
  exists); constraints fall back progressively when `facingMode` is
  rejected.
- The shutter fires from a `requestAnimationFrame` spin (frame-accurate in
  the foreground) with a plain-timeout backup for throttled tabs, at the
  offset-corrected shared timestamp — network jitter only affects when the
  *schedule* arrives (absorbed by the 4s lead), not when the shutter fires.
- If one camera fails at the shutter after the other captured, the failing
  side broadcasts `capture_failed` and the partner **discards its good
  frame** — a half-strip is no strip — returning both to a clean retry.
- Frames are exchanged as chunked broadcasts with idempotent reassembly;
  the receiver re-requests missing frames on a timer, and each side caches
  its last capture in `sessionStorage` so it can re-serve it even after a
  refresh.

### Compositing quality

- Phone (portrait) and laptop (landscape) frames are combined into fixed
  **square cells via cover-cropping**: scale uniformly, center, crop the
  overflow. Nothing is ever stretched; square is the neutral choice that
  crops both orientations gently.
- Both clients compose locally from the same two frames in the same
  canonical order, producing pixel-identical strips — no upload, no server
  render.

### Room security (no auth, by design)

- Room ids are server-generated UUIDv4s — 122 bits of entropy makes URL
  guessing computationally irrelevant. The real risk is *enumeration*, so
  the `rooms` table has RLS enabled with **no policies** and revoked
  grants: the anon key cannot read the table at all. Access goes through
  two `SECURITY DEFINER` RPCs that only support point lookups
  (`get_room(uuid)`) and server-side creation (`create_room()`).
- Client-side UUID validation rejects malformed ids before any network hit;
  `create_room` is globally throttled in SQL as a cheap abuse brake.
- Rooms expire after 24h — expired rooms are indistinguishable from
  never-existing ones, and are garbage-collected opportunistically on
  creation (no cron on the free tier). Presence caps occupancy at two.

### Free-tier resilience

- **Zero serverless functions**: the client talks straight to Supabase
  RPCs, so Vercel free-tier execution limits are simply never touched, and
  nothing is stored (frames go browser→browser over broadcast), so Storage
  quotas don't exist here either.
- Chunk size and send spacing respect Realtime's payload cap and the
  client's ~10 msg/s rate limit, with adaptive JPEG compression to a byte
  budget before chunking.
- Failure states are explicit, never silent: a paused free-tier project or
  dead network shows "the booth server isn't answering" (RPCs race an 8s
  timeout); hitting the realtime connection cap surfaces after bounded
  reconnect backoff with a retry button; missing env vars render a setup
  banner instead of a crash.

## Repository layout

```
app/                     landing + /room/[id] (all client components)
hooks/useBooth.ts        the sync engine (state machine over presence+broadcast)
hooks/useWebcam.ts       camera lifecycle
lib/protocol.ts          wire types, ordering, constants
lib/clockSync.ts         NTP-style peer clock offset estimation
lib/capture.ts           frame grab, compression, chunk transport
lib/composite.ts         photo-strip renderer
lib/rooms.ts             RPC wrappers with timeout/error mapping
supabase/migrations/     rooms table + SECURITY DEFINER RPCs
tests/                   protocol integration tests + unit tests
```
