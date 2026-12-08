// Static pages and assets served before the JSON API auth gate.
import { promises as fs } from "node:fs";
import path from "node:path";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// The chat page shows this next to the app title; a missing package must not
// leave a placeholder behind. One build label ("v0.9.3-b10") names the release
// everywhere: the badge, the asset URLs and the worker cache all use it, so a new
// build is distinguishable without carrying a timestamp around.
async function readBuildLabel(here: string): Promise<string> {
  const env = (process.env.CHAT_ROOM_BUILD_LABEL ?? "").trim();
  if (env) return env;
  for (const relative of ["../build-label", "../../build-label"]) {
    const text = await fs.readFile(path.join(here, relative), "utf8").catch(() => null);
    if (text?.trim()) return text.trim();
  }
  return "";
}

let versionTag: Promise<string> | undefined;
function chatVersionTag(here: string): Promise<string> {
  // `here` is the asset directory: the repository layout keeps it in
  // src/server, while a published snapshot may put it beside package.json.
  return (versionTag ??= (async () => {
    for (const relative of ["../package.json", "../../package.json"]) {
      const text = await fs.readFile(path.join(here, relative), "utf8").catch(() => null);
      if (text === null) continue;
      try {
        const pkg = JSON.parse(text) as { name?: unknown; version?: unknown };
        if (typeof pkg.version === "string" && pkg.version) {
          const label = await readBuildLabel(here);
          return `v${pkg.version}${label ? `-${label}` : ""}`;
        }
      } catch {
        // try the next location
      }
    }
    return "";
  })());
}

// A snapshot build appends `-snapshot` plus a commit hash. The badge shows
// `v0.8.6-snap`; asset URLs, the worker cache, and the badge tooltip keep the
// full identifier.
export function chatVersionLabel(version: string): string {
  // The badge stays short ("v0.9.3-b9"); the build stamp lives in the tooltip and
  // in every asset URL, so the badge never needs it.
  return version.replace(/-snapshot(?:\.[^-]+)?$/i, "-snap").replace(/\+.+$/, "");
}

export async function pageRoutes(
  req: Request,
  url: URL,
  here: string,
  channeld: boolean,
): Promise<Response | undefined> {
  const p = url.pathname;
  // Head probes are read-only; they must not fall through to the JSON auth gate.
  const read = req.method === "GET" || req.method === "HEAD";
  if (read && p === "/") {
    return Response.redirect(new URL("/chat", url).toString(), 302);
  }
  if (read && p === "/chat") {
    const html = await fs
      .readFile(path.join(here, "chat.html"), "utf8")
      .catch(() => null);
    if (html === null) {
      return json({ error: "chat page not found" }, 404);
    }
    const version = await chatVersionTag(here);
    return new Response(html.replaceAll("{{versionLabel}}", chatVersionLabel(version))
        .replaceAll("{{version}}", version)
        .replaceAll("{{channeld}}", channeld ? "on" : "off")
        .replaceAll("{{integrationsAdmin}}", process.env.CHATROOM_ALLOW_ADMIN === "true" ? "true" : "false"), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  // The install surface lives at the origin root so the worker controls /chat, not /assets.
  if (read && p === "/manifest.webmanifest") {
    const body = await fs.readFile(path.join(here, "manifest.webmanifest"), "utf8").catch(() => null);
    if (body === null) return json({ error: "manifest not found" }, 404);
    return new Response(body, {
      headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if (read && p === "/sw.js") {
    const body = await fs.readFile(path.join(here, "sw.js"), "utf8").catch(() => null);
    if (body === null) return json({ error: "service worker not found" }, 404);
    const version = (await chatVersionTag(here)) || "dev";
    return new Response(body.replaceAll("{{version}}", version), {
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "Service-Worker-Allowed": "/",
      },
    });
  }
  if (read && p.startsWith("/assets/")) {
    let relative: string;
    try { relative = decodeURIComponent(p.slice("/assets/".length)); }
    catch { return json({ error: "invalid asset path" }, 400); }
    const root = path.resolve(here, "assets");
    const file = path.resolve(root, relative);
    // The operator script is built with the chat modules but served only under /system.
    if (file === path.join(root, "chat", "operator.js")) return json({ error: "not found" }, 404);
    if (!relative || !file.startsWith(`${root}${path.sep}`) || !/\.(?:css|js|mjs|svg|png|jpg|ttf|woff2?)$/i.test(file)) return json({ error: "not found" }, 404);
    const data = await fs.readFile(file).catch(() => null);
    if (!data) return json({ error: "not found" }, 404);
    const type = file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : /\.(?:js|mjs)$/.test(file) ? "text/javascript" : file.endsWith(".png") ? "image/png" : file.endsWith(".jpg") ? "image/jpeg" : file.endsWith(".ttf") ? "font/ttf" : "font/woff2";
    return new Response(data, { headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
  return undefined;
}
