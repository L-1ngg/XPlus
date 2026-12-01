import { defineConfig } from 'wxt';

export default defineConfig({
  modulesDir: 'wxt-modules',
  manifest: {
    name: 'XPlus',
    description: '推荐批次回溯、最近 90 天的本地浏览历史与可选页面净化。',
    minimum_chrome_version: '120',
    permissions: ['storage', 'alarms'],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    action: {
      default_title: 'XPlus',
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
    },
  },
  zip: { sourcesTemplate: 'xplus-{version}-sources.zip' },
  hooks: {
    'build:manifestGenerated': (_context, manifest) => {
      delete manifest.chrome_url_overrides;
    },
  },
});
