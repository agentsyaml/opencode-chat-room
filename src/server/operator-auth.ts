import { safeEqual } from "./admin-state.ts";

// The operator panel is opt-in and separate from the shared room bearer. A
// short or malformed value, or the same value as the shared bearer, disables it.
const OPERATOR_TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

// Resolve once per app. A future identity provider only replaces this function.
export function resolveOperatorToken(option: string | undefined, sharedToken: string | undefined): string | undefined {
  const token = option ?? process.env.CHAT_ROOM_OPERATOR_TOKEN;
  if (!token || !OPERATOR_TOKEN.test(token)) return undefined;
  if (sharedToken && token === sharedToken) return undefined;
  return token;
}

// One place to verify the operator bearer; request paths and DB never run first.
export function operatorAuthorized(request: Request, token: string | undefined): boolean {
  if (!token) return false;
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return false;
  return safeEqual(header.slice("Bearer ".length), token);
}
