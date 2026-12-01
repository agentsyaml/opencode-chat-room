// Pending join-request review for the current room. Reuses the info/confirm
// overlay and maps 403s to the server's reviewer rule in plain language.
import { joinRequestRows } from "./info-content.mjs";
import { t } from "./i18n.mjs";
import type { ChatApp } from "./app.mjs";
import type { PaletteConfirm, PaletteItem } from "./app-types.mjs";

const reviewHint = (): string => t("join.reviewHint");
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? "unknown error"));

// Attached APIs and errors may carry a status property on a plain object too.
const statusOf = (error: unknown): number | undefined => {
  if (typeof error === "object" && error !== null && "status" in error && typeof error.status === "number") {
    return error.status;
  }
  return undefined;
};

// Palette methods owned by the still-JS palette attach module.
interface JoinApp extends ChatApp {
  paletteItems(): PaletteItem[];
}

// The methods this module attaches become visible on ChatApp for app.mts and
// the later attach migrations.
declare module "./app.mjs" {
  interface ChatApp {
    openJoinRequests(): Promise<void>;
    selectedJoinRequest(): PaletteItem | null;
    askJoinDecision(decision: "approve" | "deny"): void;
    runJoinConfirm(confirm: PaletteConfirm): Promise<void>;
  }
}

export function attachJoinRequests(Class: { prototype: ChatApp }) {
  Object.assign(Class.prototype, {
    openJoinRequests(this: JoinApp): Promise<void> {
      return this.openInfo("join-requests", t("join.title"), reviewHint(), async (room) => {
        try {
          const result = await this.api.joinRequests(room.id, this.sessionID);
          return joinRequestRows(result.requests);
        } catch (error) {
          if (statusOf(error) === 403) throw new Error(t("join.adminError"));
          throw error;
        }
      });
    },

    selectedJoinRequest(this: JoinApp): PaletteItem | null {
      const palette = this.state.palette;
      if (!palette || palette.mode !== "info" || palette.kind !== "join-requests") return null;
      return this.paletteItems()[palette.selected] ?? null;
    },

    askJoinDecision(this: JoinApp, decision: "approve" | "deny"): void {
      const palette = this.state.palette;
      const request = this.selectedJoinRequest();
      if (!palette || !request) return;
      const name = request.request?.name || request.request?.participantId || request.value;
      palette.mode = "confirm";
      palette.previous = { mode: "info", hint: palette.hint };
      palette.confirm = {
        text: decision === "approve" ? t("join.approve", { name }) : t("join.deny", { name }),
        action: `join-${decision}`,
        data: { sessionID: request.value, name },
      };
      palette.error = "";
      palette.hint = t("palette.confirmHint");
      this.touch();
    },

    async runJoinConfirm(this: JoinApp, confirm: PaletteConfirm): Promise<void> {
      const palette = this.state.palette;
      const roomId = palette?.roomId || this.state.current?.id;
      if (!palette || !roomId) return;
      const requestSessionID = confirm.data.sessionID;
      if (!requestSessionID) return;
      const decision = confirm.action === "join-approve" ? "approve" : "deny";
      palette.searching = true;
      palette.error = "";
      this.touch();
      try {
        await this.api.decideJoin(roomId, requestSessionID, this.sessionID, decision);
        this.setStatus(t(decision === "approve" ? "join.approved" : "join.denied", { name: confirm.data.name }), "success");
        await this.openJoinRequests();
      } catch (error) {
        if (this.state.palette === palette) {
          palette.mode = "info";
          palette.confirm = null;
          palette.previous = null;
          palette.searching = false;
          palette.hint = reviewHint();
          palette.error = statusOf(error) === 403 ? t("join.adminError") : errorText(error);
          this.touch();
        }
      }
    },
  });
}
