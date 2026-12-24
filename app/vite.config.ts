import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev: интерфейс на 4781, API проксируется в ядро на 4780. Сборка кладётся в web/dist, её отдаёт ядро.
export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 4781,
    strictPort: true,
    proxy: { "/api": { target: "http://127.0.0.1:4780" } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
