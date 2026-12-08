// The server fills in {{version}} so a release installs a worker that replaces the old cache.
const VERSION = "{{version}}";
const CACHE = `oc-chat-${VERSION}`;
const SHELL = "/chat";
const STATIC = [
  "/assets/base.css",
  "/assets/icons.css",
  "/assets/fluent-icons.svg",
  "/assets/settings.css",
  "/assets/conversation.css",
  "/assets/recall.css",
  "/assets/attachments.css",
  "/assets/responsive.css",
  "/assets/window-controls.css",
  "/assets/code-highlight.css",
  "/assets/room-create.css",
  "/assets/edit-room.css",
  "/assets/palette.css",
  "/assets/files.css",
  "/assets/tasks.css",
  "/assets/doc-preview.css",
  "/assets/diagram-viewer.css",
  "/assets/chat/office-preview.js",
  "/assets/office/docx.bundle.js",
  "/assets/office/xlsx.bundle.js",
  "/assets/office/pptx.bundle.js",
  "/assets/marked-18.0.4.js",
  "/assets/dompurify-3.4.7.js",
  "/assets/mermaid-11.12.2.min.js",
  "/assets/icons/icon-192.png",
  "/assets/icons/icon-512.png",
  "/assets/icons/apple-touch-icon.png",
  "/manifest.webmanifest",
];
const VERSIONED = new Set(STATIC.filter((path) => path.endsWith(".css") || /^\/assets\/(?:marked|dompurify|mermaid)-/.test(path)));
const versioned = (path: string) => `${path}?v=${VERSION}`;

type PrecachePhase = "downloading" | "ready" | "failed";
type PrecacheDetail = { total?: number; pending?: number; pendingPaths?: string[] };
type MediaEntry = {
  key: string;
  url: string;
  identity: string;
  size: number;
  usedAt: number;
  revalidatedAt: number;
};
type MediaState = "hit" | "miss" | "bypass";

// Recently viewed images live in their own cache: a release upgrades CACHE, but a photo
// should survive until the person changes identity, it ages out, or the caps evict it.
const MEDIA_CACHE = "oc-chat-media";
const MEDIA_INDEX = "/__media-index__";
const MEDIA_IDENTITY = "/__media-identity__";
const MEDIA_PATH = /^\/rooms\/[^/]+\/resources\/[^/]+\/content$/;
const IDENTITY_PATTERN = /^[0-9a-f]{16}$/;
const REVALIDATE_MS = 10 * 60 * 1000;
const MEDIA_LIMITS = { entries: 80, bytes: 64 * 1024 * 1024, age: 30 * 24 * 60 * 60 * 1000 };
// Tests lower these numbers before seeding entries; production keeps the values above.
self.__MEDIA_LIMITS__ = MEDIA_LIMITS;

// The page owns the identity (a hash of its token and session ID); this worker only
// partitions the cache by it. Unknown identity means network-only.
let mediaIdentity: string | null | undefined;
let mediaQueue: Promise<unknown> = Promise.resolve();
const queueMedia = (task: () => Promise<unknown>) => {
  const run = mediaQueue.then(task, task);
  mediaQueue = run.catch(() => {});
  return run;
};

self.addEventListener("install", (event: Event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const report = async (phase: PrecachePhase, detail: PrecacheDetail = {}) => {
      const clients = await self.clients.matchAll({ includeUncontrolled: true });
      for (const client of clients) client.postMessage({ type: "OC_PRECACHE", phase, ...detail });
    };
    // One bad optional asset must not fail the whole release: try each twice, report
    // it as pending, then let a runtime miss fetch it. The shell and the chat module
    // graph are critical: offline start breaks without them, so they fail the install.
    const grab = async (url: string): Promise<Response | null> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(url, { cache: "no-store" });
          if (response.ok) return response;
        } catch { /* Retry once, then leave it to the runtime cache miss. */ }
      }
      return null;
    };
    // Stylesheets and classic scripts carry the release version. A client still
    // running an older worker therefore misses its old cache after a deploy instead
    // of mixing new HTML with stale styles.
    const targets = STATIC.map((path) => VERSIONED.has(path) ? versioned(path) : path);
    await report("downloading", { total: targets.length + 1 });
    try {
      const shell = await grab(SHELL);
      // Same rule for the shell: install it best-effort. A silent "update failed"
      // that nobody can clear is worse than one uncached page load.
      if (!shell) { await report("ready", { pending: 1, pendingPaths: [SHELL] }); return; }
      await cache.put(SHELL, shell).catch(() => {});
      let pending = 0;
      const pendingPaths: string[] = [];
      await Promise.all(targets.map(async (url) => {
        const response = await grab(url);
        if (!response) { pending += 1; pendingPaths.push(url); return; }
        await cache.put(url, response).catch(() => {});
      }));
      // The shell is a module graph, so an offline start needs the imports too. Walk them
      // from the entry point instead of keeping a list that drifts with every new module.
      const queue: string[] = ["/assets/chat/index.js"], seen = new Set<string>();
      while (queue.length) {
        const url = queue.pop() as string;
        if (seen.has(url)) continue;
        seen.add(url);
        const response = await grab(url);
        // A module that cannot be fetched must not fail the whole release: failing
        // the install leaves the person on a stale build forever, while a runtime
        // miss only costs one network round trip.
        if (!response) { pending += 1; pendingPaths.push(url); continue; }
        const source = await response.clone().text();
        await cache.put(url, response).catch(() => {});
        for (const match of source.matchAll(/(?:from\s+"|import\(\s*")(\.\.?\/[^"]+\.js)"/g)) {
          const path = match[1];
          if (path) queue.push(new URL(path, `https://chat.invalid${url}`).pathname);
        }
      }
      await report("ready", { pending, pendingPaths });
    } catch (error) {
      await report("failed");
      throw error;
    }
    // A first install should control immediately. A replacement waits until the page
    // asks for it, so an open conversation is never reloaded without consent.
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener("message", (event: MessageEvent) => {
  if (event.data?.type === "SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  // The first message is a cheap moment to enforce the age policy even if the worker
  // was already active when this release first loaded.
  if (!self.__mediaPruned) {
    self.__mediaPruned = true;
    event.waitUntil(pruneMedia().catch(() => {}));
  }
  if (event.data?.type === "SET_MEDIA_IDENTITY") event.waitUntil(setMediaIdentity(event.data.identity).catch(() => {}));
  else if (event.data?.type === "CLEAR_MEDIA_CACHE") event.waitUntil(clearMedia().catch(() => {}));
});

self.addEventListener("activate", (event: Event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE && key !== MEDIA_CACHE && key.startsWith("oc-chat-")) await caches.delete(key);
    }
    await self.clients.claim();
  })());
  // Housekeeping must never delay or fail activation.
  event.waitUntil(pruneMedia().catch(() => {}));
});

self.addEventListener("fetch", (event: SwFetchEvent) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (MEDIA_PATH.test(url.pathname)) {
    // Partial responses do not belong in a whole-body cache; leave ranges to the browser.
    if (request.headers.has("range")) return;
    event.respondWith(mediaResponse(event));
    return;
  }
  // Chat data never comes from a cache: a stale answer would show a room that was deleted
  // and messages that were already read.
  if (url.pathname !== SHELL && !url.pathname.startsWith("/assets/")) return;
  if (url.pathname === SHELL) {
    // A page open must not wait for the server or for a release. This worker's cache
    // holds the HTML of its own version; the next worker precaches the next HTML and
    // only shows an update prompt once that install finished.
    event.respondWith((async () => {
      const cached = await caches.match(SHELL);
      if (cached) return cached;
      try {
        const response = await fetch(request);
        if (response.ok) await (await caches.open(CACHE)).put(SHELL, response.clone());
        return response;
      } catch {
        return Response.error();
      }
    })());
    return;
  }
  // Cache hits are not revalidated in the background: install already stored this
  // version's bytes, and rewriting them while an older page runs would mix releases.
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok) await (await caches.open(CACHE)).put(request, response.clone());
      return response;
    } catch {
      return Response.error();
    }
  })());
});

// Cache Storage drops URL fragments, so the partition rides a reserved query parameter.
// The index keeps the readable `${url}#${identity}` form.
const mediaBodyKey = (url: string, identity: string) => `${url}${url.includes("?") ? "&" : "?"}__media_identity__=${identity}`;
const mediaIndexKey = (url: string, identity: string) => `${url}#${identity}`;

const isMediaEntry = (item: MediaEntry | null | undefined): item is MediaEntry => Boolean(item)
  && typeof item!.url === "string" && typeof item!.key === "string" && typeof item!.identity === "string"
  && Number.isFinite(item!.size) && item!.size >= 0
  && Number.isFinite(item!.usedAt) && Number.isFinite(item!.revalidatedAt);

const isCacheable = (response: Response) => response.status !== 206
  && response.ok && response.type === "basic"
  && (response.headers.get("content-type") || "").startsWith("image/");

const tagged = (response: Response, state: MediaState) => {
  const headers = new Headers(response.headers);
  headers.set("X-Media-Cache", state);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
};

async function loadMediaIdentity(): Promise<string | null | undefined> {
  if (mediaIdentity !== undefined) return mediaIdentity;
  mediaIdentity = null;
  try {
    const cache = await caches.open(MEDIA_CACHE);
    const response = await cache.match(MEDIA_IDENTITY);
    const value: { identity?: unknown } | null = response ? await response.json() : null;
    if (typeof value?.identity === "string" && IDENTITY_PATTERN.test(value.identity)) mediaIdentity = value.identity;
  } catch { /* No stored identity means network-only media. */ }
  return mediaIdentity;
}

async function saveMediaIdentity(identity: string): Promise<void> {
  const cache = await caches.open(MEDIA_CACHE);
  await cache.put(MEDIA_IDENTITY, new Response(JSON.stringify({ identity }), { headers: { "Content-Type": "application/json" } }));
}

async function setMediaIdentity(identity: unknown): Promise<void> {
  if (typeof identity !== "string" || !IDENTITY_PATTERN.test(identity)) return;
  await queueMedia(async () => {
    const previous = await loadMediaIdentity();
    mediaIdentity = identity;
    if (previous === identity) {
      await saveMediaIdentity(identity);
      return;
    }
    // A different browser identity must never read the previous one's cached images.
    await caches.delete(MEDIA_CACHE);
    await saveMediaIdentity(identity);
  });
}

async function clearMedia() {
  await queueMedia(async () => {
    const identity = await loadMediaIdentity();
    await caches.delete(MEDIA_CACHE);
    if (identity) await saveMediaIdentity(identity);
  });
}

async function readIndex(cache: Cache): Promise<MediaEntry[]> {
  const response = await cache.match(MEDIA_INDEX);
  if (!response) return [];
  try {
    const value = await response.json();
    if (!Array.isArray(value)) throw new Error("invalid index");
    return value.filter(isMediaEntry);
  } catch {
    // A damaged index cannot account for bodies; drop them so the caps stay meaningful.
    for (const request of await cache.keys()) {
      const path = new URL(request.url).pathname;
      if (path !== MEDIA_INDEX && path !== MEDIA_IDENTITY) await cache.delete(request);
    }
    await cache.delete(MEDIA_INDEX);
    return [];
  }
}

const writeIndex = (cache: Cache, items: MediaEntry[]) => cache.put(MEDIA_INDEX, new Response(JSON.stringify(items), { headers: { "Content-Type": "application/json" } }));

async function applyLimits(cache: Cache, items: MediaEntry[]) {
  const kept = [...items].sort((a, b) => a.usedAt - b.usedAt);
  let bytes = kept.reduce((sum, item) => sum + item.size, 0);
  const evicted: MediaEntry[] = [];
  while (kept.length > MEDIA_LIMITS.entries || (bytes > MEDIA_LIMITS.bytes && kept.length)) {
    const item = kept.shift() as MediaEntry;
    bytes -= item.size;
    evicted.push(item);
  }
  for (const item of evicted) await cache.delete(mediaBodyKey(item.url, item.identity));
  await writeIndex(cache, kept);
}

async function storeMedia(url: string, identity: string, response: Response) {
  const blob = await response.blob();
  await queueMedia(async () => {
    // An identity switch queued between fetch and put must not resurrect old bytes.
    if (mediaIdentity !== identity) return;
    const cache = await caches.open(MEDIA_CACHE);
    await cache.put(mediaBodyKey(url, identity), new Response(blob, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    }));
    const key = mediaIndexKey(url, identity), now = Date.now();
    const items = (await readIndex(cache)).filter((item) => item.key !== key);
    items.push({ key, url, identity, size: blob.size, usedAt: now, revalidatedAt: now });
    await applyLimits(cache, items);
  });
}

const touchMedia = (url: string, identity: string) => queueMedia(async () => {
  const cache = await caches.open(MEDIA_CACHE);
  const items = await readIndex(cache);
  const item = items.find((entry) => entry.url === url && entry.identity === identity);
  if (!item) return;
  item.usedAt = Date.now();
  await writeIndex(cache, items);
});

const revalidating = new Set<string>();
function revalidateMedia(request: Request, url: string, identity: string): Promise<void> {
  const key = mediaIndexKey(url, identity);
  if (revalidating.has(key)) return Promise.resolve();
  revalidating.add(key);
  return (async () => {
    try {
      const response = await fetch(request);
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        await queueMedia(async () => {
          const cache = await caches.open(MEDIA_CACHE);
          const items = await readIndex(cache);
          const kept = items.filter((item) => item.key !== key);
          await cache.delete(mediaBodyKey(url, identity));
          if (kept.length !== items.length) await writeIndex(cache, kept);
        });
      } else if (response.status === 200 && isCacheable(response)) {
        await storeMedia(url, identity, response);
      }
    } catch { /* A failed revalidation must not remove a working entry. */ }
    finally { revalidating.delete(key); }
  })();
}

async function pruneMedia(): Promise<void> {
  await queueMedia(async () => {
    const cache = await caches.open(MEDIA_CACHE);
    const items = await readIndex(cache);
    const cutoff = Date.now() - MEDIA_LIMITS.age;
    const fresh = items.filter((item) => item.usedAt >= cutoff);
    for (const item of items) if (item.usedAt < cutoff) await cache.delete(mediaBodyKey(item.url, item.identity));
    await applyLimits(cache, fresh);
  });
}

async function mediaResponse(event: SwFetchEvent): Promise<Response> {
  try {
    return await serveMedia(event);
  } catch {
    // Cache Storage can be unavailable (private modes, quota). Media then stays network-only.
    try { return tagged(await fetch(event.request), "bypass"); }
    catch { return Response.error(); }
  }
}

async function serveMedia(event: SwFetchEvent): Promise<Response> {
  const request = event.request;
  const identity = await loadMediaIdentity();
  if (!identity) {
    try { return tagged(await fetch(request), "bypass"); }
    catch { return Response.error(); }
  }
  const url = request.url;
  const cache = await caches.open(MEDIA_CACHE);
  const cached = await cache.match(mediaBodyKey(url, identity));
  if (cached) {
    event.waitUntil(touchMedia(url, identity).catch(() => {}));
    const entry = (await readIndex(cache)).find((item) => item.key === mediaIndexKey(url, identity));
    // Serving stale is fine; revalidation is background hygiene for revocation/deletion.
    if (!entry || Date.now() - entry.revalidatedAt > REVALIDATE_MS) event.waitUntil(revalidateMedia(request, url, identity).catch(() => {}));
    return tagged(cached, "hit");
  }
  try {
    const response = await fetch(request);
    if (isCacheable(response)) await storeMedia(url, identity, response.clone()).catch(() => {});
    return tagged(response, "miss");
  } catch {
    return Response.error();
  }
}