/**
 * ai.ts
 * -----
 * Minimal OpenAI-compatible chat client + its config persistence. One config
 * (base_url + api_key + model) covers cloud providers (OpenAI, OpenRouter,
 * Groq, …) AND local runtimes (Ollama, LM Studio) — they all expose
 * `/chat/completions`. Requests go through the Tauri HTTP plugin so there's no
 * CORS and the key never touches a third-party origin via the browser.
 *
 * AI is opt-in and disabled by default; nothing here runs until the user turns
 * it on in Settings.
 */

import { invoke } from "@tauri-apps/api/core";
import { fetch } from "@tauri-apps/plugin-http";

/** Mirrors the Rust `AiConfig` struct (serde snake_case). */
export interface AiConfig {
  enabled: boolean;
  base_url: string;
  api_key: string;
  model: string;
  persona: string;
  temperature: number;
}

export const DEFAULT_AI: AiConfig = {
  enabled: false,
  base_url: "http://localhost:11434/v1",
  api_key: "",
  model: "llama3.2",
  persona: "",
  temperature: 0.7,
};

export async function loadAiConfig(): Promise<AiConfig> {
  try {
    return { ...DEFAULT_AI, ...(await invoke<AiConfig>("get_ai_config")) };
  } catch (e) {
    console.error("loadAiConfig failed; using defaults", e);
    return { ...DEFAULT_AI };
  }
}

export async function saveAiConfig(config: AiConfig): Promise<void> {
  await invoke("save_ai_config", { config });
}

export type ChatRole = "system" | "user" | "assistant";
export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/** Join `base_url` with `/chat/completions`, tolerating a trailing slash. */
function endpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

/**
 * Max wait for a reply. A local model loading cold can be slow, but without a
 * cap a stuck connection would hang forever with no error shown to the user.
 */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Send a chat completion and return the assistant's text. Throws an `Error`
 * with a friendly message on any failure so callers can show it inline.
 */
export async function chatComplete(cfg: AiConfig, messages: ChatMessage[]): Promise<string> {
  if (!cfg.base_url.trim()) throw new Error("Base URL belum diisi.");

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.api_key.trim()) headers["Authorization"] = `Bearer ${cfg.api_key.trim()}`;

  const url = endpoint(cfg.base_url);
  // Abort a stuck request so it surfaces as an error instead of hanging silently.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: cfg.temperature,
        stream: false,
      }),
    });
  } catch (e) {
    console.error("chatComplete fetch failed", url, e);
    if (controller.signal.aborted) {
      throw new Error(
        `Server AI tidak membalas dalam ${REQUEST_TIMEOUT_MS / 1000} detik (${cfg.base_url}). ` +
          `Pastikan server berjalan & model "${cfg.model}" sudah siap.`,
      );
    }
    // Network / DNS / connection refused (e.g. Ollama not running).
    throw new Error(`Tidak bisa menghubungi server AI (${cfg.base_url}). ${String(e)}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      throw new Error("API key ditolak (401/403). Periksa key di Pengaturan.");
    }
    if (res.status === 404) {
      throw new Error(`Model "${cfg.model}" atau endpoint tidak ditemukan (404).`);
    }
    throw new Error(`Server AI error ${res.status}. ${detail.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("Balasan AI kosong / format tak dikenal.");
  return text;
}

/** A tiny round-trip used by the "Test connection" button. */
export async function pingAi(cfg: AiConfig): Promise<string> {
  return chatComplete(cfg, [
    { role: "user", content: "Balas singkat dengan kata: ok" },
  ]);
}
