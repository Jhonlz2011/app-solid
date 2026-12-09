import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import tailwindcss from '@tailwindcss/vite';
import { compression } from 'vite-plugin-compression2';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    tailwindcss(), // TailwindCSS debe ir antes de solidPlugin
    solidPlugin(),
    compression({
      algorithms: ['brotliCompress', 'gzip'],
      exclude: [/\.(br|gz)$/],
      threshold: 1024,
      skipIfLargerOrEqual: true,
      deleteOriginalAssets: false,
    }),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate', // Fuerza la activación inmediata del nuevo SW al desplegar
      injectRegister: 'auto',
      includeAssets: ['favicon.ico', 'icons/*.png', 'branding-fallback.js'],
      injectManifest: {
        // Precachear únicamente el App Shell esencial y vendor chunks estables
        // Evita el error bad-precaching-response en despliegues al no precachear lazy queries/chunks
        globPatterns: [
          '**/assets/index-*.js',
          '**/assets/index-*.css',
          '**/assets/vendor-*.js',
          '**/*.{ico,png,svg,webp,woff,woff2}',
        ],
        globIgnores: [
          '**/*.{gz,br}',
          '**/index.html', // index.html se renderiza e inyecta dinámicamente en SSR por Elysia
          '**/assets/*.queries-*.js',
          '**/assets/chunk-*.js',
        ],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      },
      manifest: {
        name: 'Zelys',
        short_name: 'Zelys',
        id: '/?source=pwa',
        description: 'Plataforma ERP de alto rendimiento con facturación electrónica integrada, gestión de inventarios y experiencia de usuario optimizada de cero latencia',
        start_url: '/?source=pwa',
        scope: '/',
        display: 'standalone',
        theme_color: '#0e1629',
        background_color: '#000000',
        categories: ['business', 'finance', 'productivity'],
        icons: [
          {
            src: 'icons/logo-blank-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'icons/logo-blank-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any'
          },
          {
            src: 'icons/launchericon-192x192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'maskable'
          },
          {
            src: 'icons/launchericon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ],
        shortcuts: [
          {
            name: 'Nuevo Documento Electrónico',
            url: '/documents/new',
            description: 'Acceso directo para emitir nuevos comprobantes electrónicos'
          },
          {
            name: 'Ver Inventario',
            url: '/inventory',
            description: 'Acceso directo al control de stock'
          }
        ]
      }
    }),
  ],
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    port: 5173,
    host: true,
    allowedHosts: ['.localhost'],
  },
  build: {
    target: 'esnext',
    // Optimización de cachés: Separar dependencias pesadas que no cambian en chunks dedicados (Rolldown codeSplitting)
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-solid', test: /[\\/]node_modules[\\/]solid-js[\\/]/ },
            { name: 'vendor-tanstack', test: /[\\/]node_modules[\\/]@tanstack[\\/]/ },
            { name: 'vendor-form', test: /[\\/]node_modules[\\/]valibot[\\/]/ },
            { name: 'vendor-kobalte', test: /[\\/]node_modules[\\/]@kobalte[\\/]/ },
          ],
        },
      },
    },
  },
});
