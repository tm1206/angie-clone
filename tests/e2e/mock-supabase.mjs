/**
 * Minimal Supabase mock for end-to-end tests: serves the two REST RPCs the
 * app uses (create_room / get_room) and speaks enough of the Phoenix
 * channel protocol over WebSocket for the REAL supabase-js client to do
 * presence (track/untrack/state/diff) and broadcast (with ack + self-echo).
 *
 * This lets two genuine browsers run the entire booth flow against the
 * genuine client library with zero cloud dependencies.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "*",
};

export function startMockSupabase(port = 54321, { verbose = false } = {}) {
  const log = (...a) => verbose && console.log("[mock]", ...a);
  const rooms = new Map();

  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0];
      const json = (code, data) => {
        res.writeHead(code, { ...CORS, "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (url === "/rest/v1/rpc/create_room") {
        const id = randomUUID();
        const expires_at = new Date(Date.now() + 86_400_000).toISOString();
        rooms.set(id, expires_at);
        log("create_room →", id);
        json(200, [{ id, expires_at }]);
      } else if (url === "/rest/v1/rpc/get_room") {
        let p_id = null;
        try {
          p_id = JSON.parse(body || "{}").p_id;
        } catch {}
        // Accept any well-formed id so tests can also deep-link.
        const expires_at =
          rooms.get(p_id) ?? new Date(Date.now() + 86_400_000).toISOString();
        json(200, p_id ? [{ id: p_id, expires_at }] : []);
      } else {
        log("HTTP miss:", req.method, url);
        json(404, { message: "not found in mock" });
      }
    });
  });

  // ---- Phoenix-ish realtime ----
  // topic -> Map<ws, { joinRef, presences: Map<key, meta&{phx_ref}> }>
  const topics = new Map();

  const members = (topic) => {
    let m = topics.get(topic);
    if (!m) {
      m = new Map();
      topics.set(topic, m);
    }
    return m;
  };

  const presencePayload = (topic) => {
    const state = {};
    for (const { presences } of members(topic).values()) {
      for (const [key, meta] of presences) {
        (state[key] ??= { metas: [] }).metas.push(meta);
      }
    }
    return state;
  };

  // Phoenix v2 serializer: frames are arrays [join_ref, ref, topic, event, payload]
  const sendTo = (ws, join_ref, ref, topic, event, payload) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify([join_ref, ref, topic, event, payload]));
    }
  };

  const broadcastTopic = (topic, event, payload, { except = null } = {}) => {
    if (event === "presence_diff") log("diff out:", JSON.stringify(payload));
    for (const [ws, entry] of members(topic)) {
      if (ws !== except) sendTo(ws, entry.joinRef, null, topic, event, payload);
    }
  };

  const wss = new WebSocketServer({ server, path: "/realtime/v1/websocket" });

  // realtime-js sends broadcast pushes as binary "userBroadcastPush"
  // frames (kind 3): [3][jrLen][refLen][topicLen][eventLen][metaLen]
  // [encoding][joinRef][ref][topic][userEvent][metadata][payloadBytes]
  // where userEvent is the INNER broadcast event and payloadBytes the inner
  // payload — reconstruct the normal JSON envelope from it. (Relaying back
  // as a text frame is fine: the client's decoder accepts both.)
  const decodeBinaryPush = (buf) => {
    const jr = buf[1];
    const rf = buf[2];
    const tp = buf[3];
    const ev = buf[4];
    const md = buf[5];
    const enc = buf[6];
    let o = 7;
    const join_ref = buf.toString("utf8", o, (o += jr));
    const ref = buf.toString("utf8", o, (o += rf));
    const topic = buf.toString("utf8", o, (o += tp));
    const event = buf.toString("utf8", o, (o += ev));
    o += md; // skip metadata
    let payload = {};
    if (enc === 1) {
      try {
        payload = JSON.parse(buf.toString("utf8", o));
      } catch {}
    }
    return [join_ref, ref, topic, "broadcast", { type: "broadcast", event, payload }];
  };

  wss.on("connection", (ws) => {
    log("ws connected");
    ws.on("message", (raw, isBinary) => {
      let msg;
      if (isBinary && raw.length > 7 && raw[0] === 3) {
        msg = decodeBinaryPush(raw);
      } else {
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
      }
      if (!Array.isArray(msg)) return;
      const [join_ref, ref, topic, event, payload] = msg;
      if (event !== "heartbeat") log("in:", event, topic, JSON.stringify(payload)?.slice(0, 120));
      const reply = (response = {}, status = "ok") =>
        sendTo(ws, join_ref, ref, topic, "phx_reply", { status, response });

      if (topic === "phoenix" && event === "heartbeat") {
        reply({});
        return;
      }

      switch (event) {
        case "phx_join": {
          members(topic).set(ws, { joinRef: join_ref ?? ref, presences: new Map() });
          log("join", topic);
          reply({ postgres_changes: [] });
          // initial presence snapshot for the joiner
          sendTo(ws, join_ref ?? ref, null, topic, "presence_state", presencePayload(topic));
          return;
        }
        case "phx_leave": {
          dropMember(topic, ws);
          reply({});
          return;
        }
        case "presence": {
          const entry = members(topic).get(ws);
          if (!entry) return reply({}, "error");
          if (payload?.event === "track") {
            const key = payload.payload?.clientId ?? randomUUID();
            const meta = { ...payload.payload, phx_ref: randomUUID() };
            const hadOld = entry.presences.get(key);
            entry.presences.set(key, meta);
            reply({});
            // Send updates as leave-then-join in SEPARATE diffs:
            // realtime-js 2.110's presence adapter mutates live state metas
            // while building the onJoin payload, so a single diff carrying
            // the same key in joins AND leaves leaves a stale meta behind.
            if (hadOld) {
              broadcastTopic(topic, "presence_diff", {
                joins: {},
                leaves: { [key]: { metas: [hadOld] } },
              });
            }
            broadcastTopic(topic, "presence_diff", {
              joins: { [key]: { metas: [meta] } },
              leaves: {},
            });
          } else if (payload?.event === "untrack") {
            const leaves = {};
            for (const [key, meta] of entry.presences) {
              leaves[key] = { metas: [meta] };
            }
            entry.presences.clear();
            reply({});
            if (Object.keys(leaves).length) {
              broadcastTopic(topic, "presence_diff", { joins: {}, leaves });
            }
          } else {
            reply({});
          }
          return;
        }
        case "broadcast": {
          // Relay to every member INCLUDING the sender (the app subscribes
          // with self: true) and ack the send.
          reply({});
          broadcastTopic(topic, "broadcast", payload);
          return;
        }
        case "access_token":
          reply({});
          return;
        default:
          reply({});
      }
    });

    ws.on("close", () => {
      for (const topic of topics.keys()) dropMember(topic, ws);
      log("ws closed");
    });
  });

  function dropMember(topic, ws) {
    const entry = members(topic).get(ws);
    if (!entry) return;
    members(topic).delete(ws);
    const leaves = {};
    for (const [key, meta] of entry.presences) {
      leaves[key] = { metas: [meta] };
    }
    if (Object.keys(leaves).length) {
      broadcastTopic(topic, "presence_diff", { joins: {}, leaves });
    }
  }

  return new Promise((resolve) => {
    server.listen(port, () => {
      log("mock supabase on", port);
      resolve(server);
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMockSupabase(Number(process.env.PORT ?? 54321), { verbose: true });
}
