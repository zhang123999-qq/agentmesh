/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Static export: the web admin ships both as a normal Next app and as the
  // payload inside the Android shell (Capacitor loads `out/`). Every page is a
  // client component, so nothing needs a Node server at runtime.
  output: 'export',
  // `out/foo/index.html` instead of `out/foo.html` — required for the WebView
  // shell to resolve `/login/` style URLs without a rewriting proxy.
  trailingSlash: true,
  images: { unoptimized: true },
  transpilePackages: ['@agentmesh/sdk', '@agentmesh/protocol'],
  env: {
    NEXT_PUBLIC_WS_URL: process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:8787/ws',
  },
  // NOTE: the security headers that used to live here moved to the edge
  // (docker/Caddyfile). `output: 'export'` cannot emit response headers, and
  // silently dropping them would be a regression for the hosted deployment.
};

export default nextConfig;