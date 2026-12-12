import { setTimeout as sleep } from "node:timers/promises";
import type { REST } from "@discordjs/rest";
import {
  type APIGatewayBotInfo,
  type GatewayDispatchPayload,
  type GatewayReceivePayload,
  type GatewaySendPayload,
  GatewayCloseCodes as Close,
  GatewayDispatchEvents as Event,
  GatewayIntentBits,
  GatewayOpcodes as Op,
  Routes,
} from "discord-api-types/v10";
import WebSocket from "ws";

/** One JSON gateway session per token. Keep the last dispatch sequence across reconnects so Discord can
 * replay events missed during a disconnect. A fresh Identify must respect the session start limit. */
export async function gateway(
  rest: REST,
  token: string,
  signal: AbortSignal,
  enabled: () => boolean,
  status: (line: string) => void,
  dispatch: (event: GatewayDispatchPayload) => void,
) {
  let session: { id: string; url: string; username: string } | undefined;
  let seq: number | null = null;
  let attempt = 0;
  let identifyAfter = 0;

  function listen(url: string) {
    return new Promise<number>((resolve) => {
      const socket = new WebSocket(`${url}?v=10&encoding=json`, { handshakeTimeout: 15_000 });
      const stop = () => socket.terminate();
      const handshake = setTimeout(stop, 30_000);
      let heartbeat: NodeJS.Timeout | undefined;
      let awaitingAck = false;
      const send = (packet: GatewaySendPayload) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
      };
      const beat = () => {
        send({ op: Op.Heartbeat, d: seq });
        awaitingAck = true;
      };
      signal.addEventListener("abort", stop, { once: true });
      socket.on("error", stop);
      socket.on("close", (code) => {
        clearTimeout(handshake);
        clearTimeout(heartbeat);
        signal.removeEventListener("abort", stop);
        resolve(code);
      });
      socket.on("message", (bytes) => {
        if (signal.aborted) return;
        let packet: GatewayReceivePayload;
        try {
          packet = JSON.parse(bytes.toString());
        } catch {
          return stop();
        }
        switch (packet.op) {
          case Op.Hello: {
            const interval = packet.d.heartbeat_interval;
            const tick = () => {
              if (awaitingAck || !enabled()) return stop();
              beat();
              heartbeat = setTimeout(tick, interval);
            };
            heartbeat = setTimeout(tick, Math.random() * interval);
            if (session && seq !== null) {
              send({ op: Op.Resume, d: { token, session_id: session.id, seq } });
            } else {
              identifyAfter = Date.now() + 5000;
              const properties = { os: process.platform, browser: "japa", device: "japa" };
              send({ op: Op.Identify, d: { token, intents: GatewayIntentBits.DirectMessages, properties } });
            }
            break;
          }
          case Op.Heartbeat: beat(); break;
          case Op.HeartbeatAck: awaitingAck = false; break;
          case Op.InvalidSession:
            if (!packet.d) session = undefined;
            stop();
            break;
          case Op.Reconnect: stop(); break;
          case Op.Dispatch:
            seq = packet.s;
            if (packet.t === Event.Ready) {
              session = { id: packet.d.session_id, url: packet.d.resume_gateway_url, username: packet.d.user.username };
            }
            if (session && (packet.t === Event.Ready || packet.t === Event.Resumed)) {
              clearTimeout(handshake);
              attempt = 0;
              status(`@${session.username} · DMs only`);
            }
            if (enabled()) dispatch(packet);
        }
      });
    });
  }

  while (!signal.aborted) {
    if (!enabled()) {
      session = undefined;
      await sleep(5000, undefined, { signal });
      continue;
    }
    try {
      let url = session?.url;
      if (!url) {
        seq = null;
        if (identifyAfter > Date.now()) await sleep(identifyAfter - Date.now(), undefined, { signal });
        const info = await rest.get(Routes.gatewayBot()) as APIGatewayBotInfo;
        if (!info.session_start_limit.remaining) {
          status("Waiting for Discord's session limit to reset");
          identifyAfter = Date.now() + info.session_start_limit.reset_after;
          continue;
        }
        url = info.url;
      }
      if (!enabled() || signal.aborted) continue;
      const code = await listen(url);
      if (code === Close.AuthenticationFailed) return "unauthorized";
      if (code === Close.InvalidSeq || code === Close.SessionTimedOut || code === Close.NotAuthenticated) session = undefined;
      if (code >= Close.InvalidShard && code <= Close.DisallowedIntents) {
        status(`Gateway rejected connection (${code})`);
        return;
      }
    } catch {
      if (signal.aborted) return;
    }
    status("Reconnecting…");
    await sleep(Math.min(60_000, 1000 * 2 ** attempt++), undefined, { signal });
  }
}
