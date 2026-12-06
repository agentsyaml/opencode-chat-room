// Client identity: the private key never leaves this browser. The server only
// sees the public key and a short-lived ticket proving possession of it.
const LS_KEY_ID = "chat.identity.id";
const LS_KEY_PRIVATE = "chat.identity.private";

type Api = (url: string, options?: { method?: string; body?: string }) => Promise<any>;
type Stored = { identityID: string; key: CryptoKey };

const b64url = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let text = "";
  for (const byte of view) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const decode = (value: string): ArrayBuffer => {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  return bytes.buffer;
};

const importPrivate = (pkcs8: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("pkcs8", decode(pkcs8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);

function forget(): void {
  localStorage.removeItem(LS_KEY_ID);
  localStorage.removeItem(LS_KEY_PRIVATE);
}

async function storedKey(): Promise<Stored | undefined> {
  const identityID = localStorage.getItem(LS_KEY_ID);
  const pkcs8 = localStorage.getItem(LS_KEY_PRIVATE);
  if (!identityID || !pkcs8) return undefined;
  try {
    return { identityID, key: await importPrivate(pkcs8) };
  } catch {
    forget();
    return undefined;
  }
}

async function enrol(api: Api, name: string): Promise<Stored> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = b64url(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = b64url(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const body = await api("/identities", { method: "POST", body: JSON.stringify({ publicKey, name }) });
  localStorage.setItem(LS_KEY_ID, body.identity.id);
  localStorage.setItem(LS_KEY_PRIVATE, pkcs8);
  return { identityID: body.identity.id, key: await importPrivate(pkcs8) };
}

async function ticketFor(api: Api, stored: Stored, sessionID: string): Promise<string | undefined> {
  const path = `/identities/${encodeURIComponent(stored.identityID)}`;
  // The server rejects a POST without a JSON body, so send an empty object.
  const { nonce } = await api(`${path}/challenge`, { method: "POST", body: "{}" });
  const origin = location.origin;
  const payload = new TextEncoder().encode(`chat-room-identity:v1\n${nonce}\n${origin}\n${sessionID}`);
  const signature = b64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, stored.key, payload));
  const body = await api(`${path}/verify`, { method: "POST", body: JSON.stringify({ nonce, signature, sessionID }) });
  return typeof body.ticket === "string" ? body.ticket : undefined;
}

export async function identityTicket(api: Api, name: string, sessionID: string): Promise<string | undefined> {
  try {
    let stored = await storedKey();
    if (stored) {
      try {
        return await ticketFor(api, stored, sessionID);
      } catch (error) {
        // The server no longer knows this key (state reset or another server on
        // the same origin): enrol again once instead of staying identity-less.
        if ((error as { status?: number }).status !== 404) return undefined;
        forget();
      }
    }
    stored = await enrol(api, name);
    return await ticketFor(api, stored, sessionID);
  } catch {
    // Identity is optional: without a ticket the join still works as a name.
    return undefined;
  }
}
