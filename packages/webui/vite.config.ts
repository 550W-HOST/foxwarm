import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { bootHtmlPlugin } from './build/bootHtml'
import { startupPreloadPlugin } from './build/startupPreload'
import { loginHtmlPlugin } from './build/loginHtml'
import { operatorConsolePlugin } from './build/operatorConsole'
import { accountPagesPlugin } from './build/accountPages'
import { ctlRegistryPlugin } from './build/ctlRegistry'
import { yamlLanguageServerShims } from './build/yamlLanguageServerShims'

const hostedPages = process.env.FoxwarmHosted === 'false' ? [] : [operatorConsolePlugin(), accountPagesPlugin()]

export default defineConfig({
  plugins: [ctlRegistryPlugin(), react(), loginHtmlPlugin(), ...hostedPages, bootHtmlPlugin(), startupPreloadPlugin()],
  base: './', // Use relative paths for assets
  build: {
    // Keep the pre-upgrade syntax target instead of adopting Vite's newer default.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14']
  },
  worker: {
    plugins: () => [yamlLanguageServerShims()]
  },
  resolve: {
    dedupe: ['react', 'react-dom']
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true
      }
    }
  }
})
