import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'org.prismflow.app',
  appName: 'PrismFlow',
  webDir: '../../packages/ui/dist',
  server: { androidScheme: 'https' },
  android: { allowMixedContent: false, minWebViewVersion: 87 },
}

export default config
