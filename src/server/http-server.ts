// Compatibility shim: the HTTP adapter lives in src/platform so src code never
// imports from server/. Existing server-side imports may keep this path.
export * from "../platform/http-server.ts";