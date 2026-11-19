import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'dev.antigravity.pocket',
  appName: 'Antigravity Pocket',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
