import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The API's default address (PORT=3000); the e2e test starts it there too. */
const api = "http://localhost:3000";

export default defineConfig({
  plugins: [react()],
  // The browser talks to one origin and Vite forwards API calls: no CORS, no preflight requests.
  // In production a reverse proxy does the same. The trailing slash keeps "/v1beta" from matching.
  server: { port: 5173, strictPort: true, proxy: { "/v1/": api, "/dev/": api } },
  preview: { port: 4173, strictPort: true, proxy: { "/v1/": api } },
});
