// A waiting worker means a new release is ready. Never reload on our own: a page can
// hold a draft or a reply in progress, so the person decides when to apply it.
import type { App } from "./app-types.js";

const UPDATE_CHECK_MS = 30 * 60 * 1000;

interface PrecacheMessage {
  type?: unknown;
  phase?: unknown;
  pending?: unknown;
}

function isPrecacheMessage(value: unknown): value is PrecacheMessage {
  return typeof value === "object" && value !== null;
}

export function initPwa(app: App) {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  const panel = app.$("#pwaUpdate"), accept = app.$<HTMLButtonElement>("#btnPwaUpdate"), later = app.$<HTMLButtonElement>("#btnPwaLater");
  const retry = app.$<HTMLButtonElement>("#btnPwaRetry"), title = app.$("#pwaUpdateTitle"), body = app.$("#pwaUpdateBody");
  if (!panel || !accept || !later || !retry || !title || !body) return;
  let registration: ServiceWorkerRegistration | null = null;
  let waiting: ServiceWorker | null = null;
  let reloading = false;
  let reloaded = false;
  let lastCheck = 0;
  let pending = 0;
  let dismissed = false;
  let state = "idle";

  const render = (next: string, count = pending) => {
    // The first install claims this page too. It is not an upgrade, so it stays silent.
    if (!navigator.serviceWorker.controller || dismissed) return;
    state = next;
    pending = count;
    panel.hidden = false;
    panel.dataset.state = next;
    if (next === "downloading") {
      title.textContent = app.t("pwaDownloadingTitle");
      body.textContent = app.t("pwaDownloadingBody");
    } else if (next === "ready") {
      title.textContent = count > 0 ? app.t("pwaReadyPartialTitle", { count }) : app.t("pwaUpdateTitle");
      body.textContent = count > 0 ? app.t("pwaReadyPartialBody", { count }) : app.t("pwaUpdateBody");
    } else {
      title.textContent = app.t("pwaFailedTitle");
      body.textContent = app.t("pwaFailedBody");
    }
    accept.hidden = next !== "ready";
    later.hidden = next !== "ready";
    retry.hidden = next !== "failed";
    accept.disabled = !waiting;
  };
  const hide = () => {
    panel.hidden = true;
    state = "idle";
  };
  const fail = () => {
    if (!navigator.serviceWorker.controller || dismissed) return;
    render("failed");
  };
  const watchWorker = (worker: ServiceWorker | null) => {
    if (!worker) return;
    const settled = () => {
      if (worker.state === "installed") {
        waiting = worker;
        render("ready");
      } else if (worker.state === "redundant" && state === "downloading") {
        fail();
      }
    };
    settled();
    worker.addEventListener("statechange", settled);
  };
  const watchRegistration = (next: ServiceWorkerRegistration) => {
    registration = next;
    if (registration.waiting) {
      waiting = registration.waiting;
      render("ready");
    }
    registration.addEventListener("updatefound", () => {
      dismissed = false;
      waiting = null;
      render("downloading");
      watchWorker(next.installing);
    });
  };
  const checkForUpdate = () => {
    if (!registration || document.visibilityState !== "visible" || !navigator.onLine) return;
    const now = Date.now();
    if (now - lastCheck < UPDATE_CHECK_MS) return;
    lastCheck = now;
    registration.update().catch(() => {});
  };

  accept.addEventListener("click", () => {
    if (!waiting) return;
    reloading = true;
    hide();
    waiting.postMessage({ type: "SKIP_WAITING" });
  });
  // Later leaves the waiting worker in place. If every page closes it activates on the
  // next open; otherwise this page keeps running without interruption.
  later.addEventListener("click", () => {
    dismissed = true;
    hide();
  });
  retry.addEventListener("click", () => {
    dismissed = false;
    render("downloading");
    registration?.update().catch(fail);
  });
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data;
    if (!isPrecacheMessage(data) || data.type !== "OC_PRECACHE") return;
    if (data.phase === "downloading") render("downloading");
    else if (data.phase === "ready") render("ready", Number(data.pending) || 0);
    else if (data.phase === "failed") fail();
  });
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // A new worker lost the in-memory identity; the cache partition must follow this page.
    void app.postMediaIdentity?.();
    if (reloading && !reloaded) {
      reloaded = true;
      location.reload();
      return;
    }
    // Another tab may have applied the update. This page keeps its state and picks up
    // the new release on the next reload.
    waiting = null;
    dismissed = false;
    hide();
  });
  window.addEventListener("online", checkForUpdate);
  window.addEventListener("focus", checkForUpdate);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForUpdate();
  });
  window.addEventListener("load", () => {
    // Automated browsers do not model a worker's cache or its extra requests, so they
    // keep the worker out and measure the page itself.
    if (navigator.webdriver) return;
    navigator.serviceWorker.register("/sw.js").then((next) => {
      lastCheck = Date.now();
      watchRegistration(next);
    }).catch(() => {});
  });
}