import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // The workspace packages ship TypeScript sources.
  transpilePackages: ["@ramphub-perp/sdk", "@ramphub-perp/curve-math"],
  turbopack: {
    root: new URL("../..", import.meta.url).pathname,
  },
};

export default config;
