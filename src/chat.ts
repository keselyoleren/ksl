/**
 * chat.ts
 * -------
 * The unified "Ngobrol" companion. Two shapes from one window:
 *   COMPACT  — a small input pill parked under the cat. The cat answers in its
 *              speech bubble *above its head*: we run `askCat` here and drive the
 *              shared speech-bubble window DIRECTLY via `bubble-show`/`bubble-hide`
 *              (the same events proactive speech uses) — no relay through main.ts.
 *   EXPANDED — a full conversation box (header + scrollable history + input),
 *              replies rendered inline as chat bubbles.
 * Either way the full transcript is recorded, so expanding shows everything.
 *
 * Talks to an OpenAI-compatible endpoint via the shared `askCat` (converse.ts).
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWindow, Window, currentMonitor } from "@tauri-apps/api/window";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import { type AiConfig, type ChatMessage, loadAiConfig } from "./ai";
import { askCat } from "./converse";
import { loadPetName, fillPetName } from "./petName";

const win = getCurrentWindow();
const cc = document.getElementById("cc") as HTMLElement;
const messagesEl = document.getElementById("messages") as HTMLDivElement;
const noticeEl = document.getElementById("notice") as HTMLDivElement;
const form = document.getElementById("form") as HTMLFormElement;
const input = document.getElementById("input") as HTMLInputElement;
const sendBtn = document.getElementById("send") as HTMLButtonElement;
const clearBtn = document.getElementById("clear") as HTMLButtonElement;
const toggleBtn = document.getElementById("toggle") as HTMLButtonElement;
const closeBtn = document.getElementById("close") as HTMLButtonElement;

/** Conversation so far (no system message — that's rebuilt per send). */
let history: ChatMessage[] = [];
let aiConfig: AiConfig = { enabled: false, base_url: "", api_key: "", model: "", persona: "", temperature: 0.7 };
let busy = false;
let greeted = false;

// Window sizes (logical px); the surface is this minus the 10px body gutter.
const SIZE = {
  compact: { w: 320, h: 76 },
  expanded: { w: 404, h: 560 },
};

function isCompact(): boolean {
  return cc.dataset.mode !== "expanded";
}
function aiReady(): boolean {
  return aiConfig.enabled && !!aiConfig.base_url.trim();
}

// ------------------------------------------------------------------ //
// Cat speech bubble (compact mode) — drive the shared speech-bubble window
// DIRECTLY via the same `bubble-show` / `bubble-hide` events proactive speech
// uses, so the cat answers above its head. (No relay through main.ts.)
// ------------------------------------------------------------------ //

/** Reading-time hold scaled to length, clamped 4–20s. */
function holdForText(text: string): number {
  return Math.min(20000, Math.max(4000, text.length * 90));
}

let bubbleHideTimer: number | undefined;
/** Show `text` in the cat's bubble; auto-hide after `holdMs` if given. */
function catBubble(text: string, holdMs?: number): void {
  if (bubbleHideTimer) {
    clearTimeout(bubbleHideTimer);
    bubbleHideTimer = undefined;
  }
  void emit("bubble-show", text);
  if (holdMs) {
    bubbleHideTimer = window.setTimeout(() => void emit("bubble-hide"), holdMs);
  }
}

// ------------------------------------------------------------------ //
// Placement — park near the cat, like the speech-bubble window does.
// ------------------------------------------------------------------ //

async function place(): Promise<void> {
  const mode = isCompact() ? "compact" : "expanded";
  const { w, h } = SIZE[mode];
  await win.setSize(new LogicalSize(w, h));
  const scale = await win.scaleFactor().catch(() => 1);
  const bw = w * scale;
  const bh = h * scale;

  const mon = await currentMonitor().catch(() => null);
  const main = await Window.getByLabel("main").catch(() => null);

  let x: number;
  let y: number;
  if (main) {
    const [pos, size] = await Promise.all([main.outerPosition(), main.innerSize()]);
    const gap = 10 * scale;
    x = Math.round(pos.x + (size.width - bw) / 2);
    y = Math.round(pos.y + size.height + gap); // prefer below the cat
    if (mon && y + bh > mon.position.y + mon.size.height) {
      y = Math.round(pos.y - bh - gap); // no room below -> above
    }
  } else if (mon) {
    x = Math.round(mon.position.x + (mon.size.width - bw) / 2);
    y = Math.round(mon.position.y + mon.size.height * 0.18);
  } else {
    x = 100;
    y = 100;
  }

  if (mon) {
    x = Math.max(mon.position.x, Math.min(x, mon.position.x + mon.size.width - bw));
    y = Math.max(mon.position.y, Math.min(y, mon.position.y + mon.size.height - bh));
  }
  await win.setPosition(new PhysicalPosition(x, y));
}

async function setMode(mode: "compact" | "expanded"): Promise<void> {
  cc.dataset.mode = mode;
  toggleBtn.textContent = mode === "expanded" ? "⤡" : "⤢";
  toggleBtn.title = mode === "expanded" ? "Kecilkan jadi gelembung" : "Perbesar jadi box";
  await place();
  scrollToEnd();
}

// ------------------------------------------------------------------ //
// Rendering (the message list is the transcript; visible only when expanded)
// ------------------------------------------------------------------ //

function scrollToEnd(): void {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addBubble(text: string, kind: "user" | "cat" | "error"): void {
  const el = document.createElement("div");
  el.className = `msg msg--${kind}`;
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToEnd();
}

function showTyping(): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "msg msg--typing";
  el.innerHTML = "<span></span><span></span><span></span>";
  messagesEl.appendChild(el);
  scrollToEnd();
  return el;
}

function setBusy(on: boolean): void {
  busy = on;
  input.disabled = on;
  cc.classList.toggle("is-busy", on); // drives the send-button spinner
  updateSendState();
}

/** Send is available only when there's text to send and no in-flight request. */
function updateSendState(): void {
  sendBtn.disabled = busy || input.value.trim().length === 0;
}

// ------------------------------------------------------------------ //
// Sending
// ------------------------------------------------------------------ //

async function send(text: string): Promise<void> {
  if (busy) return;
  const compact = isCompact();
  addBubble(text, "user"); // record (hidden in compact, shown on expand)
  setBusy(true);

  // Compact: the cat "thinks" + replies in its bubble above its head.
  // Expanded: an inline typing indicator in the message list.
  const typing = compact ? null : showTyping();
  if (compact) catBubble("💭…");

  try {
    // `askCat` appends the user line itself, so pass the prior turns only.
    const reply = await askCat(text, history);
    history.push({ role: "user", content: text }, { role: "assistant", content: reply });
    if (typing) typing.remove();
    addBubble(reply, "cat");
    if (compact) catBubble(reply, holdForText(reply));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (typing) typing.remove();
    addBubble(msg, "error");
    if (compact) catBubble(msg, holdForText(msg));
  } finally {
    setBusy(false);
    input.focus();
  }
}

// ------------------------------------------------------------------ //
// View state
// ------------------------------------------------------------------ //

/** Opening greeting (static — no API call), seeded into the transcript once. */
function greet(): void {
  if (greeted) return;
  greeted = true;
  addBubble("Hai! Aku Keselyoleren 🐱 Ada yang ingin diobrolkan atau ditanyakan?", "cat");
}

function applyEnabledState(): void {
  const ok = aiReady();
  noticeEl.hidden = ok;
  form.hidden = !ok;
  if (!ok) {
    // Can't chat — show the notice + settings button, which needs the box.
    void setMode("expanded");
    return;
  }
  if (messagesEl.childElementCount === 0) greet();
  input.focus();
}

// ------------------------------------------------------------------ //
// Wiring
// ------------------------------------------------------------------ //

form.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  updateSendState(); // programmatic clear doesn't fire 'input'
  void send(text);
});

input.addEventListener("input", updateSendState);

clearBtn.addEventListener("click", () => {
  history = [];
  greeted = false;
  messagesEl.replaceChildren();
  greet();
  input.focus();
});

toggleBtn.addEventListener("click", () => {
  void setMode(isCompact() ? "expanded" : "compact");
});

closeBtn.addEventListener("click", () => void win.hide());

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") void win.hide();
});

// In compact mode the pill behaves like the old quick-ask bar: clicking away
// tucks it back out of sight. The expanded box stays put.
window.addEventListener("blur", () => {
  if (isCompact()) void win.hide();
});

document.getElementById("openSettings")!.addEventListener("click", () => void invoke("open_settings"));

// Pick up config changes made in Settings while the window stays open.
void listen("ai-config-updated", async () => {
  aiConfig = await loadAiConfig();
  applyEnabledState();
});

// Each time the menu/tray (re)opens the companion, start fresh under the cat —
// compact if the AI is ready, else the box (so the notice shows). History kept.
void listen("chat-opened", () => {
  void setMode(aiReady() ? "compact" : "expanded").then(() => input.focus());
});

async function init(): Promise<void> {
  aiConfig = await loadAiConfig();
  // Refer to the pet by its name (custom or global default) in placeholders.
  const name = await loadPetName();
  fillPetName(name);
  input.placeholder = `Tanya ${name}…`;
  await setMode(aiReady() ? "compact" : "expanded");
  applyEnabledState();
  updateSendState();
  input.focus();
}

void init();
