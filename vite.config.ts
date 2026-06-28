import { defineConfig } from "vite";

// @tauri-apps/cli sets TAURI_DEV_HOST when running on a physical device.
const host = process.env.TAURI_DEV_HOST;

// https://vitejs.dev/config/
export default defineConfig({
  // Prevent Vite from obscuring Rust errors in the terminal.
  clearScreen: false,
  // Tauri expects a fixed port; fail loudly if it is taken.
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: {
      // Don't watch the Rust source tree from the frontend dev server.
      ignored: ["**/src-tauri/**"],
    },
  },
  // Produce assets compatible with the Tauri webviews.
  build: {
    target: ["es2021", "chrome100", "safari13"],
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
    // Multi-page: the widget (index) + the standalone settings window.
    rollupOptions: {
      input: {
        main: "index.html",
        settings: "settings.html",
        stats: "stats.html",
        menu: "menu.html",
        bubble: "bubble.html",
        chat: "chat.html",
        onboarding: "onboarding.html",
      },
    },
  },
});
