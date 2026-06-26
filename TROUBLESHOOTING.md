# Cross-Platform Troubleshooting (OS Quirks)

The global keyboard hook and the transparent always-on-top window are the two areas where each OS
behaves differently. Below are the three issues you are most likely to hit and how to handle them.

---

## 1. macOS — Accessibility permission for the global key hook

macOS blocks reading global keyboard input unless the app is explicitly trusted. Until you grant
it, `device_query` reads an empty key state and the cat **won't react to typing** (it still
drags/resizes — the app degrades gracefully, it does not crash).

**Grant access:**

1. Open **System Settings → Privacy & Security → Accessibility**.
2. Enable **Keselyoleren** in the list. During development the host process is your terminal /
   IDE (e.g. **Terminal**, **iTerm**, **VS Code**), so enable *that* instead.
3. **Fully quit and relaunch** the app (toggling the switch is not enough — the process must
   restart to pick up the new trust).

> Tip: if the app isn't listed, drag the built `.app` (or your terminal) into the list with the
> **+** button.

Transparency note: the window uses Tauri's `macOSPrivateApi` (`macos-private-api` cargo feature +
`"macOSPrivateApi": true` in `tauri.conf.json`). Both are already configured — without them the
macOS window would render with an opaque background.

---

## 2. Linux — Wayland blocks global hooks (use X11/Xorg)

For security, **Wayland does not allow** applications to globally grab/inspect keyboard input
(by design — it prevents keyloggers). Under Wayland the poll reads nothing and typing animation
won't work. `device_query` talks to **X11**, so:

- **Log into an X11 / Xorg session** (at the login screen choose *"GNOME on Xorg"* / *"Plasma
  (X11)"* etc.), or
- Force X11 for the app via XWayland: `GDK_BACKEND=x11 npm run tauri dev`.

Verify your session:

```bash
echo "$XDG_SESSION_TYPE"   # "x11" works, "wayland" will block the hook
```

The poll simply returns no keys when blocked; the widget itself still runs.

Also ensure the Tauri Linux WebView deps are installed (`webkit2gtk`, `librsvg`, etc.) per the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

---

## 3. Windows — High-DPI scaling / transparent-window offset

On displays with scaling other than 100% (e.g. 125%, 150%), physical and logical pixels differ.
Resizing with *physical* pixels makes a frameless transparent window appear to drift or jump.

**How this app avoids it:**

- All resizing uses **`LogicalSize`** (see `resize_window` / `set_window_size` in
  `src-tauri/src/lib.rs`), and the current size is read back via `scale_factor()` before applying a
  delta. Logical sizing keeps the widget visually stable across scaling factors.
- WebView2 is DPI-aware by default, so the rendered cat stays crisp.

If you still see blurriness on a scaled display, confirm **WebView2 Runtime** is installed and up
to date, and that you are not running the app under a forced-DPI compatibility shim.

---

## 4. Cross-compiling a Windows installer from macOS / Linux

Tauri can't natively cross-build a Windows installer — the default
`--target x86_64-pc-windows-msvc` run panics with
`Result::unwrap() on an Err value: NotAttempted("llvm-rc")` because the Windows
resource compiler is missing. `make windows` works around this with
[`cargo-xwin`](https://github.com/rust-cross/cargo-xwin) (provides the MSVC SDK +
CRT) plus LLVM and NSIS.

**One-time setup (macOS / Homebrew):**

```bash
rustup target add x86_64-pc-windows-msvc
cargo install cargo-xwin
brew install llvm makensis        # llvm provides llvm-rc; makensis builds the .exe
```

Then:

```bash
make windows   # -> src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*-setup.exe
```

Notes:

- Only the **NSIS `.exe`** format cross-compiles. The **`.msi` (WiX)** target
  needs a real Windows host — use `make windows-native` there, or let CI build it.
- The Makefile adds Homebrew's LLVM to `PATH` automatically (`$(brew --prefix llvm)/bin`).
- The installer is **unsigned**; Windows SmartScreen will warn on first run.
  Code-signing requires a Windows host + certificate.
- To build every platform's native installer at once, push a tag and let
  GitHub Actions (`.github/workflows/release.yml`) do it.

---

## General: nothing happens when I type

1. macOS → grant Accessibility (section 1). Linux → use X11 (section 2).
2. The paws only animate while keys are actively pressed; after you stop typing they return to
   idle after a ~120 ms debounce (intentional, so fast typing doesn't flicker).
3. The key state is **polled** (~60 Hz) via `device_query` rather than hooked, so there is no
   event-tap to crash — if the previous build force-closed while typing, that path is gone.
