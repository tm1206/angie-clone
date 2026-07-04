import { getSupabase } from "./supabase";

export type RoomInfo = { id: string; expiresAt: string };

export type RoomResult =
  | { status: "ok"; room: RoomInfo }
  | { status: "not_found" }
  | { status: "rate_limited" }
  | { status: "unconfigured" }
  // Covers network failure AND a paused free-tier Supabase project — both
  // present as a hung/failed fetch, and the UI message treats them together.
  | { status: "unreachable" };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isRoomId(id: string): boolean {
  return UUID_RE.test(id);
}

const RPC_TIMEOUT_MS = 8000;

async function withTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), RPC_TIMEOUT_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

type RoomRow = { id: string; expires_at: string };

export async function createRoom(): Promise<RoomResult> {
  const supabase = getSupabase();
  if (!supabase) return { status: "unconfigured" };
  try {
    const { data, error } = await withTimeout(
      // .rpc() returns a thenable builder; wrap in a real promise for race
      Promise.resolve(supabase.rpc("create_room"))
    );
    if (error) {
      if (error.message.includes("rate_limited")) return { status: "rate_limited" };
      return { status: "unreachable" };
    }
    const row = (Array.isArray(data) ? data[0] : data) as RoomRow | undefined;
    if (!row) return { status: "unreachable" };
    return { status: "ok", room: { id: row.id, expiresAt: row.expires_at } };
  } catch {
    return { status: "unreachable" };
  }
}

export async function getRoom(id: string): Promise<RoomResult> {
  if (!isRoomId(id)) return { status: "not_found" };
  const supabase = getSupabase();
  if (!supabase) return { status: "unconfigured" };
  try {
    const { data, error } = await withTimeout(
      Promise.resolve(supabase.rpc("get_room", { p_id: id }))
    );
    if (error) return { status: "unreachable" };
    const row = (Array.isArray(data) ? data[0] : data) as RoomRow | undefined;
    if (!row) return { status: "not_found" };
    return { status: "ok", room: { id: row.id, expiresAt: row.expires_at } };
  } catch {
    return { status: "unreachable" };
  }
}
