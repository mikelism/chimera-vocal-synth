import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Start downloading the engine with the page. main.tsx awaits the wasm before any UI, and without
 * this the fetch only began once index.js had loaded and run: one round trip later on a phone.
 */
function preloadWasm(): Plugin {
  return {
    name: "chimera-preload-wasm",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(_html, ctx) {
        const wasm = Object.keys(ctx.bundle ?? {}).find((f) => f.endsWith(".wasm"));
        if (!wasm) return [];
        return [{ tag: "link", attrs: { rel: "preload", href: `/${wasm}`, as: "fetch", type: "application/wasm", crossorigin: "" }, injectTo: "head-prepend" }];
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), preloadWasm()],
  worker: { format: "es" },
  build: { target: "es2022", sourcemap: true },
  server: { host: "127.0.0.1", port: 5317, strictPort: true, allowedHosts: true },
  preview: { host: "127.0.0.1", port: 5318, strictPort: true, allowedHosts: true },
});
