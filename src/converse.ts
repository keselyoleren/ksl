/**
 * converse.ts
 * -----------
 * The one place that turns a user message into a personalized AI reply. Shared
 * by the full chat window (chat.ts) and the quick "ask the cat" bubble flow
 * (main.ts): load config + learned state, build the system prompt, call the
 * model, then quietly save any `[[remember: …]]` facts.
 */

import { emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { type ChatMessage, loadAiConfig, chatComplete } from "./ai";
import { loadProductivity, saveProductivity } from "./productivity";
import { buildSystemPrompt, extractMemory, mergeFacts } from "./profile";

/** How many prior turns of context to send. */
export const HISTORY_LIMIT = 12;

/**
 * Ask the cat. `priorHistory` is the conversation *before* this message (the
 * user line is appended here). Returns the display-ready reply (memory tags
 * stripped). Throws an `Error` with a friendly message on failure.
 */
export async function askCat(userText: string, priorHistory: ChatMessage[] = []): Promise<string> {
  const ai = await loadAiConfig();
  if (!ai.enabled) {
    throw new Error("Asisten AI belum aktif. Aktifkan di Pengaturan ⚙️");
  }

  const state = await loadProductivity();
  // The pet's name lives in PetConfig (config.json), separate from state.
  let petName: string | undefined;
  try {
    const cfg = await invoke<{ name?: string | null }>("get_config");
    petName = cfg.name?.trim() || undefined;
  } catch {
    /* name is optional — fall back to the generic persona */
  }
  const system: ChatMessage = { role: "system", content: buildSystemPrompt(ai, state, petName) };
  const payload: ChatMessage[] = [
    system,
    ...priorHistory.slice(-HISTORY_LIMIT),
    { role: "user", content: userText },
  ];

  const reply = await chatComplete(ai, payload);
  const { clean, facts } = extractMemory(reply);

  if (facts.length) {
    state.profile.facts = mergeFacts(state.profile.facts, facts);
    try {
      await saveProductivity(state);
      await emit("productivity-updated");
    } catch (e) {
      console.error("remember facts failed", e);
    }
  }

  return clean || reply;
}
