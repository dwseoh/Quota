import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // browser code only sees NEXT_PUBLIC_ names, so API_URL is copied in at build time
  env: { NEXT_PUBLIC_API_URL: process.env.API_URL },
  devIndicators: false
};

export default nextConfig;
