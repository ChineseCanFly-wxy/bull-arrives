import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath, URL } from "url";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [vue()],

  // 前端构建指纹：打进 bundle 里，用于排查「WebView 加载了旧版前端」的问题。
  // 界面上显示的构建号 = 这个值，与 exe 的构建时间应一致。
  define: {
    __BULL_FRONTEND_BUILD__: JSON.stringify(new Date().toISOString().replace("T", " ").slice(0, 19)),
  },

  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  cacheDir: fileURLToPath(new URL("./src-tauri/target/vite-cache", import.meta.url)),
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 3000,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  build: {
    outDir: fileURLToPath(new URL("./src-tauri/target/frontend", import.meta.url)),
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        ticker: fileURLToPath(new URL("./ticker.html", import.meta.url)),
        toast: fileURLToPath(new URL("./toast.html", import.meta.url)),
        tickerRemark: fileURLToPath(new URL("./ticker-remark.html", import.meta.url)),
        tickerQuick: fileURLToPath(new URL("./ticker-quick.html", import.meta.url)),
      },
      output: {
        manualChunks(id) {
          // Keep the chart engine separate from the shared window entries.
          if (id.includes("/node_modules/klinecharts/")) return "klinecharts";
          // This is the largest UI subtree. Let Rollup keep its dependencies
          // together rather than forcing cycles between Naive UI components.
          if (id.includes("/node_modules/naive-ui/es/data-table/")) return "naive-data-table";
          // The four windows share the Vue runtime; utility libraries can be
          // cached independently of the application code.
          if (id.includes("/node_modules/vue/") || id.includes("/node_modules/@vue/") || id.includes("/node_modules/pinia/")) return "vue-runtime";
          if (id.includes("/node_modules/lodash-es/") || id.includes("/node_modules/date-fns/")) return "vendor-utils";
        },
      },
    },
  },
}));
