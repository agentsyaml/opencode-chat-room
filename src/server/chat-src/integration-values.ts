// Parsing and account-reference checks for integration rules and inbound routes.
type UnknownRecord = Record<string, unknown>;
type Translate = (key: string, values?: Record<string, string | number>) => string;
type IntegrationAccount = {
  id: string;
  platform: string;
  pluginId: string;
  envKeys?: string[];
  storedKeys?: string[];
  envSet?: Record<string, string>;
  envDelete?: string[];
  envClear?: boolean;
  state?: string;
  lastError?: string;
};
type IntegrationPlugin = { pluginId: string; name: string; platform: string };
const isRecord = (value: unknown): value is UnknownRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function cleanError(error: unknown, fallback: string) {
  const detail = error instanceof Error ? error.message || error : error;
  const value = String(detail || "").trim()
    .replace(/channeld/gi, "integrations")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(secret|token|password|authorization|api[_-]?key)\b\s*[:=]\s*\S+/gi, "$1=[redacted]");
  return value || fallback;
}

export function stateLabel(state: string, text: Translate) {
  return text({
    started: "integrationsStateStarted", starting: "integrationsStateStarting", stopped: "integrationsStateStopped",
    error: "integrationsStateError", failed: "integrationsStateError",
  }[state] || "integrationsStateUnknown");
}

export function accountBody(account: IntegrationAccount) {
  const body: { id: string; platform: string; pluginId: string; env?: Record<string, string>; envDelete?: string[] } = { id: account.id, platform: account.platform, pluginId: account.pluginId };
  if (account.envClear) { body.env = {}; return body; }
  const setKeys = Object.keys(account.envSet || {});
  if (setKeys.length) body.env = account.envSet;
  const deleted = (account.envDelete || []).filter((key) => !setKeys.includes(key));
  // Delete-only edits must omit env; {} means clear every stored key.
  if (deleted.length) body.envDelete = deleted;
  return body;
}

export function normalizeAccount(account: UnknownRecord): IntegrationAccount {
  const envKeys = Array.isArray(account.envKeys) ? account.envKeys.filter((key): key is string => typeof key === "string") : [];
  return {
    id: String(account.id || ""),
    platform: String(account.platform || ""),
    pluginId: String(account.pluginId || ""),
    envKeys,
    storedKeys: [...envKeys],
    envSet: {},
    envDelete: [],
    envClear: false,
    state: typeof account.state === "string" ? account.state : "unknown",
    lastError: typeof account.lastError === "string" ? account.lastError : "",
  };
}

export function knownPlugins(data: { plugins: IntegrationPlugin[]; accounts: IntegrationAccount[] }): IntegrationPlugin[] {
  const plugins = [...data.plugins];
  for (const account of data.accounts) {
    if (account.pluginId && !plugins.some((plugin) => plugin.pluginId === account.pluginId)) {
      plugins.push({ pluginId: account.pluginId, name: account.pluginId, platform: account.platform });
    }
  }
  return plugins;
}

function jsonLine(value: string, message: string) {
  const position = /position (\d+)/.exec(message), row = /line (\d+)/i.exec(message);
  return position ? value.slice(0, Number(position[1])).split("\n").length : row ? Number(row[1]) : 1;
}

export function parseRules(value: string, accounts: IntegrationAccount[], text: Translate): unknown[] {
  let rules;
  try { rules = JSON.parse(value || "[]"); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(text("integrationsInvalidJson", { line: jsonLine(value, message) }));
  }
  return checkRules(rules, accounts, text);
}

export function checkRules(rules: unknown, accounts: IntegrationAccount[], text: Translate): unknown[] {
  if (!Array.isArray(rules)) throw new Error(text("integrationsInvalidRules"));
  const known = new Set(accounts.map((account) => account.id));
  rules.forEach((rule: unknown, index: number) => {
    const ruleNumber = index + 1;
    if (!isRecord(rule)) throw new Error(text("integrationsInvalidRules"));
    const from = rule.from;
    if (!isRecord(from) || from.platform !== "chatroom" || from.account !== "center") {
      throw new Error(text("integrationsFromRequired", { index: ruleNumber }));
    }
    if (!Array.isArray(rule.to) || !rule.to.length) {
      throw new Error(text("integrationsTargetRequired", { index: ruleNumber, target: 1, field: "to" }));
    }
    rule.to.forEach((target: unknown, targetIndex: number) => {
      if (!isRecord(target)) throw new Error(text("integrationsInvalidRules"));
      for (const field of ["platform", "account", "room"]) {
        const value = target[field];
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(text("integrationsTargetRequired", { index: ruleNumber, target: targetIndex + 1, field }));
        }
      }
      const targetAccount = typeof target.account === "string" ? target.account : "";
      if (!known.has(targetAccount)) {
        throw new Error(text("integrationsTargetMissing", { index: ruleNumber, target: targetIndex + 1, account: targetAccount }));
      }
    });
  });
  return rules;
}

export function parseInbound(value: string, accounts: IntegrationAccount[], text: Translate): unknown[] {
  let inbound;
  try { inbound = JSON.parse(value || "[]"); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(text("integrationsInvalidJson", { line: jsonLine(value, message) }));
  }
  return checkInbound(inbound, accounts);
}

export function checkInbound(inbound: unknown, accounts: IntegrationAccount[]): unknown[] {
  if (!Array.isArray(inbound)) throw new Error("Inbound routes must be a JSON array.");
  const known = new Map<string, IntegrationAccount>(accounts.map((account): [string, IntegrationAccount] => [account.id, account]));
  inbound.forEach((route: unknown, index: number) => {
    const label = `Inbound route ${index + 1}`;
    if (!isRecord(route) || !isRecord(route.from)) throw new Error(`${label}: from is required.`);
    const from = route.from;
    for (const field of ["platform", "account", "room"]) {
      const value = from[field];
      if (typeof value !== "string" || !value.trim()) throw new Error(`${label}: from.${field} is required.`);
    }
    if (from.event !== undefined && typeof from.event !== "string") throw new Error(`${label}: from.event must be a string.`);
    const fromAccount = typeof from.account === "string" ? from.account : "";
    const account = known.get(fromAccount);
    if (!account) throw new Error(`${label}: account “${fromAccount}” does not exist.`);
    if (account.platform !== from.platform) throw new Error(`${label}: account “${fromAccount}” belongs to “${account.platform}”.`);
    if (!isRecord(route.to) || typeof route.to.room !== "string" || !route.to.room.trim()) throw new Error(`${label}: to.room is required.`);
  });
  return inbound;
}