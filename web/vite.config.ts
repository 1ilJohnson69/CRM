import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // API_URL points a second copy of the web app at another server (the practice database's, say)
    proxy: { '/api': process.env.API_URL ?? 'http://localhost:4000' },
  },
});
