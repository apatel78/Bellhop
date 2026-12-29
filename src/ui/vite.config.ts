import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // Inlined files would be data: addresses, which the app's security policy does not allow.
  build: { outDir: "../../dist/ui", emptyOutDir: true, assetsInlineLimit: 0 },
});
