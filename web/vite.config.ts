import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { VitePWA, type ManifestOptions } from 'vite-plugin-pwa'
import { defineConfig } from 'vitest/config'
import { defaultLocale, locales, manifestFilename, supportedLocales, translate, type Locale } from './src/i18n/catalogs.ts'

const manifestBase = {
  short_name: 'Common Ground',
  theme_color: '#244e41',
  background_color: '#f4f6f1',
  display: 'standalone',
  orientation: 'portrait-primary',
  start_url: './',
  scope: './',
  categories: ['productivity', 'government', 'social'],
  icons: [
    { src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
    { src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    { src: 'pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
} satisfies Partial<ManifestOptions>

function localizedManifest(locale: Locale): Partial<ManifestOptions> {
  return {
    ...manifestBase,
    name: translate(locale, 'meta.title'),
    description: translate(locale, 'meta.description'),
    lang: locale,
    dir: locales[locale].direction,
  }
}

export default defineConfig({
  base: './',
  plugins: [
    vue(),
    {
      name: 'common-ground:localized-manifests',
      apply: 'build',
      generateBundle() {
        for (const locale of supportedLocales) {
          if (locale === defaultLocale) continue
          this.emitFile({ type: 'asset', fileName: manifestFilename(locale), source: JSON.stringify(localizedManifest(locale)) })
        }
      },
    },
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: localizedManifest(defaultLocale),
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,webp,woff2}', 'manifest-*.webmanifest'],
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
})
