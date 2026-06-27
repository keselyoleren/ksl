/**
 * todos.ts
 * --------
 * Pure helpers for the mini to-do list the cat "guards". They operate on a
 * `TodoItem[]` (the `todos` slice of `ProductivityState`) and mutate it in
 * place; the settings window persists + broadcasts after each change.
 */

import type { TodoItem } from "./productivity";

/** Reasonably-unique id without pulling in a uuid dependency. */
export function genId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Append a trimmed item; ignores blank text. Returns the new item or null. */
export function addTodo(list: TodoItem[], text: string): TodoItem | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const item: TodoItem = {
    id: genId(),
    text: trimmed,
    done: false,
    focus_seconds: 0,
    recurrence: "none",
  };
  list.push(item);
  return item;
}

/**
 * Uncheck recurring items whose period has rolled over. Called from the daily
 * rollover (`stats.ts`): a "daily" task resets every new day; a "weekly" task
 * resets only at the start of a week (Monday). Only flips `done` — `focus_seconds`
 * stays accumulative, matching the rest of the to-do tracking.
 */
export function resetRecurring(list: TodoItem[], now: Date = new Date()): void {
  const isMonday = now.getDay() === 1;
  for (const t of list) {
    if (!t.done) continue;
    if (t.recurrence === "daily" || (t.recurrence === "weekly" && isMonday)) {
      t.done = false;
    }
  }
}

export function toggleTodo(list: TodoItem[], id: string): void {
  const item = list.find((t) => t.id === id);
  if (item) item.done = !item.done;
}

export function removeTodo(list: TodoItem[], id: string): void {
  const i = list.findIndex((t) => t.id === id);
  if (i >= 0) list.splice(i, 1);
}

/** Drop all completed items (e.g. a "clear done" button). */
export function clearDone(list: TodoItem[]): void {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].done) list.splice(i, 1);
  }
}
