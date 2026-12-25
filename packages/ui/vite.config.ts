import react from '@vitejs/plugin-react'

export default {
  base: './',
  build: {
    target: 'chrome87',
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('/node_modules/yaml/')) return 'yaml'
          return undefined
        },
      },
    },
  },
  plugins: [react()],
}
