import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @zama-fhe/sdk ships a Web Worker for FHE encryption (web() relayer).
// Vite handles `new Worker(new URL(...))` inside node_modules; the SDK
// falls back to main-thread encryption if the worker cannot spawn.
export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    // The SDK loads WASM/worker assets; excluding it from pre-bundling keeps
    // those asset URLs intact in dev.
    exclude: ["@zama-fhe/sdk"],
  },
});
