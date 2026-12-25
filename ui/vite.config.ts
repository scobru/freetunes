import { defaultAllowedOrigins, defineConfig } from "vite";

// base "./": Freenet serves the app from a sandboxed iframe under a contract path.
export default defineConfig({
  base: "./",
  build: { target: "es2022", assetsInlineLimit: 0 },
  // "null": the Create page's studio runs in a sandboxed frame with an opaque origin.
  server: { cors: { origin: [defaultAllowedOrigins, "null"] } },
});
