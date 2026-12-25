import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// FilesHelper is served from the root of https://fileshelper.github.io/
export default defineConfig({
  base: '/',
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        // Worker sub-chunks (pdf-lib, worker pdfjs) load on demand & cache via runtime route
        chunkFileNames: 'assets/lazy-w-[name]-[hash].js',
      },
    },
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    // pdfjs-dist 4.x uses top-level await. ES2022 is supported by every Safari
    // version that also supports OPFS (15.2+), which the app already requires.
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        // Keep heavy on-demand libraries in named lazy-* chunks so Workbox
        // excludes them from initial precache and caches them on first use.
        manualChunks(id) {
          if (id.includes('image-studio.js')) return 'lazy-img-studio';
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('pdf-lib')) return 'lazy-pdf-lib';
          if (id.includes('mammoth') || id.includes('read-excel-file')) return 'lazy-office';
          if (id.includes('epubjs') || id.includes('jszip')) return 'lazy-epub';
          if (id.includes('tesseract')) return 'lazy-ocr';
          if (id.includes('@ffmpeg')) return 'lazy-ffmpeg';
          if (id.includes('minisearch')) return 'lazy-search';
          if (id.includes('exifr') || id.includes('browser-id3-writer') || id.includes('qrcode')) return 'lazy-meta';
          if (id.includes('pdfjs-dist')) return 'pdf';
          return undefined;
        },
      },
    },
  },
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util', '@ffmpeg/core'],
    esbuildOptions: { target: 'es2022' },
  },
  plugins: [
    VitePWA({
      // Keep our own service worker logic (legacy-cache migration, update prompt)
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      registerType: 'prompt',
      injectRegister: false,
      // public/manifest.webmanifest is the single source of truth
      manifest: false,
      injectManifest: {
        globPatterns: ['**/*.{js,mjs,css,html,png,svg,ico,webmanifest}'],
        globIgnores: ['404.html', 'sw.js', '**/lazy-*.js', '**/*.wasm', '**/node_modules/**/*'],
        // The pdf.js worker is ~1.4 MB; allow it to be precached for offline use
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
});
