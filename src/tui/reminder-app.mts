// Reminder management on top of the shared palette overlay: list, create,
// pause/resume, edit text and delete. Schedule parsing stays pure in
// info-content.mjs so errors can be tested without a renderer.
import { parseReminderSchedule, reminderRows } from "./info-content.mjs";
import { sanitizeText } from "./messages.mjs";
import { t } from "./i18n.mjs";
import type { ChatApp } from "./app.mjs";
import type { PaletteConfirm, PaletteItem, PalettePrompt, PaletteState } from "./app-types.mjs";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error ?? "unknown error"));
const reminderHint = (): string => t("reminder.hint");

function promptScheduleLabel(): string {
  return t("reminder.schedulePrompt");
}

// Palette methods owned by the still-JS palette attach module.
interface ReminderApp extends ChatApp {
  paletteItems(): PaletteItem[];
}

// The methods this module attaches become visible on ChatApp for app.mts and
// the later attach migrations.
declare module "./app.mjs" {
  interface ChatApp {
    openReminders(): Promise<void>;
    reminderPalette(): PaletteState | null;
    reminderRoomId(palette: PaletteState | null): string | undefined;
    selectedReminder(): PaletteItem | null;
    startReminderCreate(): void;
    startReminderEdit(): void;
    toggleReminder(): Promise<void>;
    askDeleteReminder(): void;
    submitReminderPrompt(prompt: PalettePrompt, value: string): Promise<void>;
    runReminderConfirm(confirm: PaletteConfirm): Promise<void>;
  }
}

export function attachReminders(Class: { prototype: ChatApp }) {
  Object.assign(Class.prototype, {
    openReminders(this: ReminderApp): Promise<void> {
      return this.openInfo("reminders", t("reminder.title"), reminderHint(), async (room) =>
        reminderRows(await this.api.reminders(room.id, this.sessionID)));
    },

    reminderPalette(this: ReminderApp): PaletteState | null {
      const palette = this.state.palette;
      return palette?.mode === "info" && palette.kind === "reminders" ? palette : null;
    },

    reminderRoomId(this: ReminderApp, palette: PaletteState | null): string | undefined {
      return palette?.roomId || this.state.current?.id;
    },

    selectedReminder(this: ReminderApp): PaletteItem | null {
      const palette = this.reminderPalette();
      return palette ? this.paletteItems()[palette.selected] ?? null : null;
    },

    startReminderCreate(this: ReminderApp): void {
      const palette = this.reminderPalette();
      if (!palette) return;
      palette.mode = "prompt";
      palette.error = "";
      palette.prompt = { label: t("reminder.textPrompt"), value: "", action: "reminder-text", data: {} };
      palette.hint = t("palette.enterNextHint");
      this.touch();
    },

    startReminderEdit(this: ReminderApp): void {
      const palette = this.reminderPalette();
      const reminder = this.selectedReminder();
      if (!palette || !reminder) return;
      palette.mode = "prompt";
      palette.error = "";
      palette.prompt = {
        label: t("reminder.textPrompt"),
        value: reminder.text ?? "",
        action: "reminder-edit-text",
        data: { id: reminder.value },
      };
      palette.hint = t("palette.enterSaveHint");
      this.touch();
    },

    async toggleReminder(this: ReminderApp): Promise<void> {
      const palette = this.reminderPalette();
      const reminder = this.selectedReminder();
      const roomId = this.reminderRoomId(palette);
      if (!palette || !reminder || !roomId) return;
      palette.searching = true;
      palette.error = "";
      this.touch();
      try {
        await this.api.updateReminder(roomId, reminder.value, this.sessionID, { paused: !reminder.paused });
        this.setStatus(t(reminder.paused ? "reminder.resumed" : "reminder.paused"), "success");
        await this.openReminders();
      } catch (error) {
        if (this.state.palette === palette) {
          palette.searching = false;
          palette.error = errorText(error);
          this.touch();
        }
      }
    },

    askDeleteReminder(this: ReminderApp): void {
      const palette = this.reminderPalette();
      const reminder = this.selectedReminder();
      if (!palette || !reminder) return;
      palette.mode = "confirm";
      palette.error = "";
      palette.previous = { mode: "info", hint: palette.hint };
      palette.confirm = {
        text: t("reminder.deleteConfirm", { text: sanitizeText(reminder.text).slice(0, 50) }),
        action: "reminder-delete",
        data: { id: reminder.value },
      };
      palette.hint = t("palette.deleteHint");
      this.touch();
    },

    async submitReminderPrompt(this: ReminderApp, prompt: PalettePrompt, value: string): Promise<void> {
      const palette = this.state.palette;
      const roomId = this.reminderRoomId(palette);
      if (!palette || palette.mode !== "prompt") return;
      if (!roomId) {
        palette.error = t("info.joinFirst");
        this.touch();
        return;
      }
      if (prompt.action === "reminder-text") {
        const text = String(value ?? "").trim();
        if (!text) {
          palette.error = t("reminder.textRequired");
          this.touch();
          return;
        }
        palette.prompt = {
          label: promptScheduleLabel(),
          value: "",
          action: "reminder-schedule",
          data: { text },
        };
        palette.hint = t("reminder.scheduleHint");
        palette.error = "";
        this.touch();
        return;
      }
      if (prompt.action === "reminder-schedule") {
        const text = String(prompt.data.text ?? "").trim();
        if (!text) {
          palette.error = t("reminder.textRequired");
          this.touch();
          return;
        }
        let schedule: ReturnType<typeof parseReminderSchedule>;
        try {
          schedule = parseReminderSchedule(value);
        } catch (error) {
          palette.error = errorText(error);
          this.touch();
          return;
        }
        palette.searching = true;
        palette.error = "";
        this.touch();
        try {
          await this.api.createReminder(roomId, this.sessionID, text, schedule);
          this.setStatus(t("reminder.created"), "success");
          await this.openReminders();
        } catch (error) {
          if (this.state.palette === palette) {
            palette.searching = false;
            palette.error = errorText(error);
            this.touch();
          }
        }
        return;
      }
      if (prompt.action === "reminder-edit-text") {
        const text = String(value ?? "").trim();
        if (!text) {
          palette.error = t("reminder.textRequired");
          this.touch();
          return;
        }
        const id = prompt.data.id;
        if (!id) return;
        palette.searching = true;
        palette.error = "";
        this.touch();
        try {
          await this.api.updateReminder(roomId, id, this.sessionID, { text });
          this.setStatus(t("reminder.updated"), "success");
          await this.openReminders();
        } catch (error) {
          if (this.state.palette === palette) {
            palette.searching = false;
            palette.error = errorText(error);
            this.touch();
          }
        }
      }
    },

    async runReminderConfirm(this: ReminderApp, confirm: PaletteConfirm): Promise<void> {
      const palette = this.state.palette;
      const roomId = this.reminderRoomId(palette);
      if (!palette || !roomId) return;
      const id = confirm.data.id;
      if (!id) return;
      palette.searching = true;
      this.touch();
      try {
        await this.api.deleteReminder(roomId, id, this.sessionID);
        this.setStatus(t("reminder.deleted"), "success");
        await this.openReminders();
      } catch (error) {
        if (this.state.palette === palette) {
          palette.searching = false;
          palette.error = errorText(error);
          this.touch();
        }
      }
    },
  });
}
