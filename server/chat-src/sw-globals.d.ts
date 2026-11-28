// Service-worker types for the isolated web check, which has DOM libs but no
// WebWorker lib. They add compile-time members only; the runtime is unchanged.
interface SwClient {
  postMessage(message: unknown): void;
}

interface SwClients {
  claim(): Promise<void>;
  matchAll(options?: { includeUncontrolled?: boolean; type?: string }): Promise<SwClient[]>;
}

interface SwFetchEvent extends Event {
  readonly request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

interface SwMediaLimits {
  entries: number;
  bytes: number;
  age: number;
}

interface Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface WindowEventMap {
  fetch: SwFetchEvent;
}

interface Window {
  __MEDIA_LIMITS__: SwMediaLimits;
  __mediaPruned?: boolean;
  clients: SwClients;
  registration: ServiceWorkerRegistration;
  skipWaiting(): Promise<void>;
}