import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default {
  base: './',
  build: { target: 'chrome87' },
  plugins: [react(), tailwindcss()],
}
