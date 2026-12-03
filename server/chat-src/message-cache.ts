import type { App, Room } from "./app-types.js";

// IndexedDB snapshots of joined rooms so a reopen renders from local history
// and only the delta comes from the server. Every failure degrades to the
// normal remote fetch; the cache never blocks the chat.
const DB_NAME = "chat-room-history";
const STORE = "rooms";
const CACHE_LIMIT = 2000;

interface CachedRoom {
  roomId: string;
  name: string;
  savedAt: number;
  room: Room;
}

let opening: Promise<IDBDatabase> | undefined;
function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error("IndexedDB unavailable")); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "roomId" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("IndexedDB blocked"));
  });
  return opening;
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  return new Promise<T | undefined>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request === undefined ? undefined : (request as IDBRequest<T>).result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function loadCachedRooms(): Promise<CachedRoom[]> {
  try {
    const records = (await withStore<CachedRoom[]>("readonly", (store) => store.getAll())) || [];
    // Older snapshots may still carry optimistic rows that no server can confirm.
    return records.map((record) => Array.isArray(record?.room?.messages)
      ? { ...record, room: { ...record.room, messages: record.room.messages.filter((message) => !message.pending) } }
      : record);
  } catch { return []; }
}

export async function deleteCachedRoom(roomId: string) {
  try { await withStore("readwrite", (store) => store.delete(roomId)); } catch { /* optional cache */ }
}

const pending = new Map<string, number>();
export function cacheRoomSoon(app: App, roomId: string) {
  if (pending.has(roomId)) return;
  pending.set(roomId, window.setTimeout(() => {
    pending.delete(roomId);
    const entry = app.state.rooms.get(roomId);
    if (!entry?.room) return;
    // Optimistic rows only live in this session; on reload they could never be confirmed.
    const messages = entry.room.messages.filter((message) => !message.pending).slice(-CACHE_LIMIT);
    const snapshot = { ...entry.room, messages };
    void withStore("readwrite", (store) => store.put({ roomId, name: entry.name, savedAt: Date.now(), room: snapshot })).catch(() => {});
  }, 800));
}
