import type { ChannelConfig, RuleTarget } from "./config.ts";
import type { Endpoint } from "./protocol.ts";

export function parseTarget(value: string): Endpoint | undefined {
  const parts = value.split("/");
  if (parts.length !== 3) return undefined;
  const [platform, accountId, roomId] = parts;
  if (!platform || !accountId || !roomId) return undefined;
  return { platform, accountId, roomId };
}

export function startFailureReason(accountId: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = `adapter ${accountId} failed to start: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

export function validateTargets(config: ChannelConfig): void {
  const accounts = new Map(config.accounts.map((account) => [account.id, account]));
  for (const rule of config.rules) {
    const local = rule.to.some((target) => {
      const account = accounts.get(target.account);
      return account ? "native" in account.adapter : false;
    });
    if (local && (
      rule.from.platform !== "chatroom"
      || rule.from.account !== "center"
      || rule.from.room === "*"
      || rule.from.event !== "message.forward_requested"
    )) {
      throw new Error(`config: rule "${rule.id}" targets a local account without a concrete chatroom/center forward source`);
    }
    for (const target of rule.to) {
      const account = accounts.get(target.account);
      if (!account) {
        throw new Error(`config: rule "${rule.id}" targets unknown account "${target.account}"`);
      }
      if (account.platform !== target.platform) {
        throw new Error(
          `config: rule "${rule.id}" targets platform "${target.platform}" but account "${target.account}" is "${account.platform}"`,
        );
      }
      if ("native" in account.adapter && target.room === "*") {
        throw new Error(`config: rule "${rule.id}" targets a local account, so it must name one room`);
      }
    }
  }
  for (const entry of config.autoForward) {
    for (const target of entry.to) {
      const account = accounts.get(target.account);
      if (account && "native" in account.adapter) {
        throw new Error(`config: autoForward cannot target local account "${target.account}"`);
      }
    }
  }
  for (const route of config.inbound) {
    const account = accounts.get(route.from.account);
    if (!account) {
      throw new Error(`config: inbound route sources unknown account "${route.from.account}"`);
    }
    if (account.platform !== route.from.platform) {
      throw new Error(
        `config: inbound route sources platform "${route.from.platform}" but account "${route.from.account}" is "${account.platform}"`,
      );
    }
  }
}

export function toEndpoint(config: ChannelConfig, ruleId: string, target: RuleTarget): Endpoint {
  const account = config.accounts.find((item) => item.id === target.account);
  if (!account) {
    throw new Error(`config: rule "${ruleId}" targets unknown account "${target.account}"`);
  }
  return { platform: target.platform, accountId: account.id, roomId: target.room };
}