// Progressive room replies: create one message, then rewrite it while it grows.
import { appendRoomMessage, readState, updateMessageText } from "../../state/store.ts";
import { jsonObject } from "../json-body.ts";
import { touchActive, wakeMentionedSessions } from "../wake.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type LiveStream = { roomId: string; sessionID: string; messageId: string; publishedAt: number };
export type StreamPublisher = (args: { roomId: string; messageId: string; sessionID: string; text: string; done: boolean }) => void;
// In-memory only: a restart abandons open streams, and the next append begins
// a new message. Clients keep the text they already rendered.
const live = new Map<string, LiveStream>();
const MAX_LIVE_STREAMS = 500;

export async function streamRoutes(
  req: Request,
  url: URL,
  serveWakeUrl: string,
  publish?: StreamPublisher,
): Promise<Response | undefined> {
  const m = url.pathname.match(/^\/rooms\/([^/]+)\/streams$/);
  if (!m) return undefined;
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  let roomId: string;
  try {
    roomId = decodeURIComponent(m[1]!);
  } catch {
    return json({ error: "invalid room id" }, 400);
  }
  const body = await jsonObject<Record<string, unknown>>(req);
  if (!body) return json({ error: "JSON object body is required" }, 400);
  const sessionID = typeof body.sessionID === "string" ? body.sessionID : "";
  const streamId = typeof body.streamId === "string" ? body.streamId.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const done = body.done === true;
  if (!sessionID) return json({ error: "sessionID is required" }, 400);
  if (!streamId || streamId.length > 100) return json({ error: "streamId must be 1-100 characters" }, 400);
  if (!text) return json({ error: "text is required" }, 400);
  if (text.length > 5000) return json({ error: "text too long (max 5000)" }, 400);

  const existing = live.get(streamId);
  if (existing) {
    if (existing.roomId !== roomId || existing.sessionID !== sessionID) {
      return json({ error: "stream belongs to another session" }, 409);
    }
    const result = await updateMessageText(roomId, existing.messageId, sessionID, text);
    if (result.status !== "ok") {
      live.delete(streamId);
      if (result.status === "missing") return json({ error: "stream message is gone; start a new streamId" }, 409);
      if (result.status === "recalled") return json({ error: "stream message was recalled" }, 409);
      if (result.status === "not_member") return json({ error: "session is no longer a room member" }, 409);
      return json({ error: "not found" }, 404);
    }
    if (done) live.delete(streamId);
    // Feishu cards update at 5 QPS; one update a second is plenty for reading.
    // Card updates are heavy on mobile clients; one push every 1.5 s is still live.
    if (publish && (done || Date.now() - existing.publishedAt >= 1500)) {
      existing.publishedAt = Date.now();
      publish({ roomId, messageId: existing.messageId, sessionID, text, done });
    }
    touchActive(sessionID);
    return json({ status: "ok", messageId: existing.messageId, done });
  }

  // The stream id doubles as the retry key, so two concurrent first calls
  // converge on one message instead of appending twice.
  const result = await appendRoomMessage(roomId, sessionID, text, false, streamId);
  if (result.status !== "ok") {
    if (result.status === "missing") return json({ error: "room not found" }, 404);
    return json({ error: "session is not a room member" }, 409);
  }
  if (live.size >= MAX_LIVE_STREAMS) {
    const oldest = live.keys().next();
    if (!oldest.done) live.delete(oldest.value);
  }
  if (!done) live.set(streamId, { roomId, sessionID, messageId: result.message.id, publishedAt: Date.now() });
  if (publish) publish({ roomId, messageId: result.message.id, sessionID, text, done });
  touchActive(sessionID);
  if (!result.duplicate) {
    const room = await readState((svc) => svc.getRoom(roomId));
    void wakeMentionedSessions(serveWakeUrl, roomId, room.name, text, sessionID, result.message);
  }
  return json({ status: "ok", messageId: result.message.id, done }, 201);
}
