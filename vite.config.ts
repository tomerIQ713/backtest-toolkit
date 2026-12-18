import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { handleApi } from './server/api.ts'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'api',
      configureServer(server) {
        server.middlewares.use((req, res, next) => (req.url?.startsWith('/api/') ? void handleApi(req, res) : next()))
      },
    },
  ],
})
