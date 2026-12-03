import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// base './' lets the built site work from any folder (e.g. GitHub Pages).
// assetsDir '' puts every built file next to index.html (no sub-folder to forget when uploading).
export default defineConfig({
  base: './', plugins: [react()], build: { assetsDir: '' },
  define: { __BUILD__: JSON.stringify(new Date().toISOString().slice(0, 16).replace('T', ' ')) },
})
