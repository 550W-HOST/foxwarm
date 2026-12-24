import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { bootHtmlPlugin } from './build/bootHtml.ts'
import { browserLogHtmlPlugin } from './build/browserLogHtml.ts'
import { katexQuietPlugin } from './build/katexQuietPlugin.ts'
import { startupPreloadPlugin } from './build/startupPreload.ts'
import { loginHtmlPlugin } from './build/loginHtml.ts'
import { operatorConsolePlugin } from './build/operatorConsole.ts'
import { accountPagesPlugin } from './build/accountPages.ts'
import { ctlRegistryPlugin } from './build/ctlRegistry.ts'
import { yamlLanguageServerShims } from './build/yamlLanguageServerShims.ts'

export const webuiConfig = ({ hosted }: { hosted: boolean }) => defineConfig({
  plugins: [
    ctlRegistryPlugin(), react(), loginHtmlPlugin(),
    ...(hosted ? [operatorConsolePlugin(), accountPagesPlugin()] : []),
    katexQuietPlugin(), browserLogHtmlPlugin(), bootHtmlPlugin(), startupPreloadPlugin(),
  ],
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

export default defineConfig(() => webuiConfig({ hosted: process.env.FoxwarmHosted !== 'false' }))
