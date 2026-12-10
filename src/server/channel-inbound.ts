// Inbound relay: one room message per committed platform event and route. It
// runs inside the host lifecycle, so it lives beside it rather than in routes.
import { databasePath } from "../state/store.ts";
import { writeSqliteStateWithDatabase } from "../state/sqlite-state.ts";
import { ensureChannelAccountMember } from "../state/channel-entities.ts";
import { joinRoomMember } from "./room-join.ts";
import {
  inboundRoomText,
  inboundRoutes,
  type ChannelConfig,
  type IngestEvent,
  type RuleTarget,
} from "../../packages/chat-room-channeld/src/public.ts";
import { inboundAttachments } from "./channel-attachments.ts";

/**
 * Build the inbound-room notifier. One room message is appended per committed
 * event and route. The marker table and message append share one SQLite
 * transaction, so a retry after a transport failure cannot duplicate a room
 * message; a failed append rolls the channel event back in the host so Feishu
 * retries instead of ACKing a lost notification. Inbound events never match
 * outbound rules.
 */
export function createInboundRelay(config: ChannelConfig, auto?: {
  publish: (origin: RuleTarget, roomId: string, message: { id: string; text: string; createdAt: number }, targets: RuleTarget[]) => Promise<void>;
}): {
  onIngestCommitted: (event: IngestEvent) => Promise<void>;
  notificationOnly: (event: IngestEvent) => boolean;
} {
  return {
    notificationOnly: (event) => inboundRoutes(config, event).length > 0,
    onIngestCommitted: async (event) => {
      const created: Array<{ roomId: string; origin: RuleTarget; message: { id: string; text: string; createdAt: number } }> = [];
      for (const route of inboundRoutes(config, event)) {
        const text = inboundRoomText(event, route);
        if (!text && !event.content?.attachments?.length) continue;
        // Resource uploads are idempotent per event, room, and index, so a
        // retried event reuses the same rows instead of duplicating files.
        const markers = await inboundAttachments(event, route.to.room);
        const body = [text, ...markers].filter(Boolean).join("\n");
        if (!body) continue;
        await writeSqliteStateWithDatabase(databasePath(), (svc, registry, db) => {
          db.exec(
            `CREATE TABLE IF NOT EXISTS channel_inbound_relays (
               event_id TEXT NOT NULL,
               room_id TEXT NOT NULL,
               relayed_at INTEGER NOT NULL,
               PRIMARY KEY (event_id, room_id)
             )`,
          );
          const inserted = db.query(
            "INSERT OR IGNORE INTO channel_inbound_relays (event_id, room_id, relayed_at) VALUES (?, ?, ?)",
          ).run(event.eventId, route.to.room, Date.now());
          if (Number(inserted.changes) === 0) return;
          const channel = ensureChannelAccountMember(db, svc, {
            platform: event.source.platform,
            account: event.source.accountId,
            roomId: route.to.room,
          });
          // Registry membership is what the web, TUI and member lists read.
          joinRoomMember(svc, registry, route.to.room, {
            sessionID: channel.accountId,
            participantId: channel.accountId,
            name: channel.name,
            host: "channeld",
          });
          // The account is the sender: the web client shows its name on the
          // relay card, so a channel message never looks like a system event.
          const message = svc.sendMessage(route.to.room, channel.accountId, body, channel.accountId);
          // The room message id is the only handle a reply needs: it resolves
          // back to the exact chat this message came from.
          db.exec(
            `CREATE TABLE IF NOT EXISTS channel_inbound_messages (
               room_id TEXT NOT NULL,
               message_id TEXT NOT NULL,
               platform TEXT NOT NULL,
               account TEXT NOT NULL,
               chat_id TEXT NOT NULL,
               PRIMARY KEY (room_id, message_id)
             )`,
          );
          db.query(
            "INSERT OR REPLACE INTO channel_inbound_messages (room_id, message_id, platform, account, chat_id) VALUES (?, ?, ?, ?, ?)",
          ).run(route.to.room, message.id, route.from.platform, route.from.account, route.from.room);
          created.push({
            roomId: route.to.room,
            origin: { platform: route.from.platform, account: route.from.account, room: route.from.room },
            message,
          });
          // Remember where this room's inbound came from so a reply can return
          // to the same chat without a per-chat rule.
          db.exec(
            `CREATE TABLE IF NOT EXISTS channel_inbound_sources (
               room_id TEXT NOT NULL,
               platform TEXT NOT NULL,
               account TEXT NOT NULL,
               chat_id TEXT NOT NULL,
               last_at INTEGER NOT NULL,
               PRIMARY KEY (room_id, platform, account, chat_id)
             )`,
          );
          db.query(
            `INSERT INTO channel_inbound_sources (room_id, platform, account, chat_id, last_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(room_id, platform, account, chat_id) DO UPDATE SET last_at = excluded.last_at`,
          ).run(route.to.room, event.source.platform, event.source.accountId, route.from.room, Date.now());
        });
        // Explicit source → target entries are the only automatic relays; the
        // default stays manual, and a target equal to the origin is skipped by
        // the publisher so a rule cannot echo back into the chat it came from.
        const autoEntry = config.autoForward.find((candidate) =>
          candidate.from.platform === event.source.platform
          && candidate.from.account === event.source.accountId
          && candidate.from.room === route.from.room);
        if (auto && autoEntry) {
          for (const item of created) {
            await auto.publish(item.origin, item.roomId, item.message, autoEntry.to);
          }
        }
        created.length = 0;
      }
    },
  };
}
