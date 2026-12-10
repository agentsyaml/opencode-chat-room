import { busyDelay, isBusyError, MAX_BUSY_ATTEMPTS, type StateDatabase } from "./sqlite.ts";

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function immediate<T>(db: StateDatabase, fn: () => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return db.transaction(fn).immediate(); }
    catch (error) {
      if (!isBusyError(error) || attempt >= MAX_BUSY_ATTEMPTS) throw error;
      await pause(busyDelay(attempt));
    }
  }
}
