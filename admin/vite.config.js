import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Local development: send /api to the backend when VITE_API_BASE_URL is not set.
    proxy: {
      '/api': 'http://127.0.0.1:4000',
    },
  },
});
