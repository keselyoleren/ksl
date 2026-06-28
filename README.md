# Keselyoleren 🐱⌨️

A lightweight, cross-platform desktop pet built with **Tauri v2 (Rust)** + **vanilla TypeScript**.
A transparent, frameless, always-on-top pixel-art cat sits on your desktop and bangs its paws in
real time whenever you type — anywhere on the system.

- **Transparent & frameless** — only the cat is visible, floating over your wallpaper and apps.
- **Always on top** — never hidden behind your editor, browser, or game.
- **Global key hook** — animates from system-wide keyboard input (polled via `device_query`), not just this window.
- **Eyes follow the cursor** — the default cat's pupils track your mouse anywhere on screen.
- **Crisp pixel art** at any size (`image-rendering: pixelated`).
- **Drag to move**, **scroll to resize**, **right-click for the menu**.
- **Settings page** — a dedicated window to:
  - pick a built-in **cat style**: the classic **Bongo Cat** sprite, plus generated
    palettes (Putih Klasik, Oranye, Hitam, Abu-abu, Krem Siam, Pink Kawaii, Mint),
  - upload your own idle / typing image (click to pick or drag-and-drop),
  - and adjust the size.
  Custom images are copied into app data; the choice is remembered across restarts.

  > The **Bongo Cat** frames in `src/assets/` are derived from the well-known Bongo Cat
  > meme animation (idle + two bonging poses). Eyes are baked into that sprite, so the
  > cursor-tracking pupils only apply to the *generated* palette styles.
- Light footprint: no web framework, generated default art (no bundled image assets).

## Prerequisites

- **Node.js** ≥ 18 and **npm**
- **Rust** (stable) — https://rustup.rs
- Platform WebView / build deps per the
  [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/)
  (macOS: Xcode CLT; Windows: WebView2 + MSVC; Linux: `webkit2gtk` + `librsvg` etc.)

## Develop

```bash
npm install
npm run tauri dev        # launches the widget with hot-reload
```

> The `tauri` CLI is installed locally as a dev dependency, so no global install is needed.

## Build a release bundle

A `Makefile` wraps the common builds:

```bash
make build           # bundle for the current OS
make mac             # macOS universal (Intel + Apple Silicon)
make windows         # cross-build a Windows NSIS .exe from macOS/Linux
make windows-native  # .msi + .exe (run on Windows)
make linux           # .deb / .rpm / AppImage (run on Linux)
make artifacts       # list produced bundles
make help            # all targets
```

> **Cross-compiling for Windows from macOS/Linux** needs `cargo-xwin`, LLVM
> (`llvm-rc`) and `makensis` — see [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md#4--cross-compiling-a-windows-installer-from-macos--linux).
> Only the NSIS `.exe` format cross-compiles; `.msi` (WiX) needs a real Windows host.

### All platforms at once (CI)

Push a tag to build native installers for all three OSes via GitHub Actions
(`.github/workflows/release.yml`); the bundles are attached to a draft release:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

You can also trigger it manually (**Actions → Release → Run workflow**) to get
the bundles as build artifacts without cutting a release.

## Installing on Linux

The `.deb` / `.rpm` / `.AppImage` are built on Ubuntu 22.04, so they need
**glibc ≥ 2.35 and webkit2gtk-4.1** — they do **not** run on older distros
(e.g. Ubuntu 20.04, which ships glibc 2.31 and only webkit2gtk-4.0). This is a
Tauri v2 toolchain constraint, not an app bug.

| Your distro | Use this |
| ----------- | -------- |
| Ubuntu 22.04+ / Debian 12+ / recent Fedora | `sudo apt install ./Keselyoleren_*.deb` (use `apt`, not `dpkg -i`, so deps resolve) — or the `.rpm` / `.AppImage` |
| **Anything older, or "it just won't install"** | **The Flatpak** — it bundles its own runtime (glibc + webkit2gtk), so it runs everywhere |

```bash
# Flatpak — works on every distro, including Ubuntu 20.04:
flatpak install --user ./Keselyoleren.flatpak
flatpak run com.pixelbongo.cat
```

> The cat reacts to **system-wide** typing only under an **X11** session — Wayland
> blocks global key monitoring for any app (Flatpak or not). On Wayland the window
> still works; it just won't animate from typing in other apps.

## Usage

| Action            | How                                                            |
| ----------------- | ------------------------------------------------------------- |
| Move the cat      | Click-and-drag the cat                                         |
| Resize            | Scroll up (bigger) / down (smaller) over the cat, or use the size slider in Settings |
| Open settings     | Right-click → *⚙️ Pengaturan…* (upload custom images, drag-and-drop, resize) |
| Change skin       | Right-click → *Ganti Skin (Idle)* / *Ganti Skin (Typing)*, or use Settings |
| Reset to default  | Right-click → *Reset ke Default*, or *Reset ke Bawaan* in Settings |
| Quit              | Right-click → *Keluar*                                         |

Config is stored at the OS app-config dir, e.g.
`~/Library/Application Support/com.pixelbongo.cat/config.json` (macOS).

## Project layout

```
index.html              # widget DOM (single <img> + context menu)
settings.html           # standalone settings window DOM
src/pixelArt.ts         # generates the default cat skins on a canvas -> PNG data-URLs
src/main.ts             # events, resize, skin swapping, persistence
src/settings.ts         # settings window: upload/drag-drop images, size slider
src/style.css           # transparent bg, pixelated rendering, drag region
src/settings.css        # settings window theme
src-tauri/src/lib.rs    # device_query polling worker, resize, config & image commands
src-tauri/tauri.conf.json
src-tauri/capabilities/default.json
```

## Cross-platform notes

See [`TROUBLESHOOTING.md`](./TROUBLESHOOTING.md) for the three important OS quirks
(macOS Accessibility permission, Linux Wayland global-hook block, Windows High-DPI).
