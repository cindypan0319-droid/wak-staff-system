import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  reactStrictMode: true,
  outputFileTracingRoot: process.cwd(),
  serverExternalPackages: ["pdfjs-dist"],
  distDir: process.env.WAK_SUPPLY_DEMO === "1" ? ".next-supply-demo" : ".next",
  devIndicators: process.env.WAK_SUPPLY_DEMO === "1" ? false : undefined,
};

export default nextConfig;
