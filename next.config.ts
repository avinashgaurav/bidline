import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  serverExternalPackages: ["sharp", "unpdf", "mailparser", "mammoth"],
  // The demo loader (a server action on the dashboard) reads the sample
  // supplier files off disk; ship them with the dashboard's function.
  outputFileTracingIncludes: { "/": ["./public/samples/**/*"] },
  // The page where someone allows Claude in must never be framed by another site.
  async headers() {
    return [{ source: "/oauth/:path*", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Content-Security-Policy", value: "frame-ancestors 'none'" }] }];
  },
};

export default nextConfig;
