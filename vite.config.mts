// Plugins
import Components from 'unplugin-vue-components/vite'
import Vue from '@vitejs/plugin-vue'
import Vuetify, { transformAssetUrls } from 'vite-plugin-vuetify'
import VueRouter from 'unplugin-vue-router/vite'
import basicSsl from '@vitejs/plugin-basic-ssl'

// Utilities
import { defineConfig } from 'vite'
import { fileURLToPath, URL } from 'node:url'
import { execSync } from 'node:child_process'

/** 构建期注入 App 版本: git describe (tag + 提交数 + 短哈希 + dirty), 失败回退 package.json.version */
let __APP_VERSION__ = 'dev'
try {
  __APP_VERSION__ = execSync('git describe --tags --always --dirty', {
    cwd: fileURLToPath(new URL('.', import.meta.url)),
  }).toString().trim()
} catch { /* 非 git 环境 (如 CI 导出包): 保持 dev, 由 App.vue 回退 package.json 版本 */ }

// https://vitejs.dev/config/
export default defineConfig({
  base: './', // GitHub Pages / Electron 需要相对路径，否则资源加载失败
  plugins: [
    // Web Bluetooth 要求安全上下文 (HTTPS)，自签名证书供局域网手机调试
    basicSsl(),
    VueRouter({
      dts: 'src/typed-router.d.ts',
    }),
    Vue({
      template: { transformAssetUrls },
    }),
    // https://github.com/vuetifyjs/vuetify-loader/tree/master/packages/vite-plugin#readme
    Vuetify({
      autoImport: true,
      styles: {
        configFile: 'src/styles/settings.scss',
      },
    }),
    Components({
      dts: 'src/components.d.ts',
    }),
  ],
  optimizeDeps: {
    exclude: [
      'vuetify',
      'vue-router',
      'unplugin-vue-router/runtime',
      'unplugin-vue-router/data-loaders',
      'unplugin-vue-router/data-loaders/basic',
    ],
  },
  define: { 'process.env': {}, __APP_VERSION__: JSON.stringify(__APP_VERSION__) },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('src', import.meta.url)),
    },
    extensions: [
      '.js',
      '.json',
      '.jsx',
      '.mjs',
      '.ts',
      '.tsx',
      '.vue',
    ],
  },
  server: {
    port: 3000,
    host: true, // 监听 0.0.0.0，允许局域网手机访问
  },
})
