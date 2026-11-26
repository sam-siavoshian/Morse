// Builds one page of the renderer into ../ui. The shell (app/shell.js) serves
// exactly overlay.{html,js,css} and settings.{html,js,css} from app/ui under
// morse-app://ui/, with a CSP of script-src 'self' and font-src 'self', so each
// page is one HTML file, one script and one stylesheet, nothing else:
// no shared chunks, no fonts (the platform's own faces, as the kit prefers),
// images inlined. scripts/build.mjs runs this once per page.
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const page = process.env.MORSE_PAGE || "overlay";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { dedupe: ["react", "react-dom"] },
  base: "/",
  build: {
    outDir: "../ui",
    emptyOutDir: false,
    target: "chrome130",
    sourcemap: false,
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: 0,
    reportCompressedSize: false,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: { [page]: `${page}.html` },
      output: {
        entryFileNames: `${page}.js`,
        assetFileNames: (info) => ((info.names?.[0] || info.name || "").endsWith(".css") ? `${page}.css` : "unused/[name]-[hash][extname]"),
        codeSplitting: false,
      },
    },
  },
});
