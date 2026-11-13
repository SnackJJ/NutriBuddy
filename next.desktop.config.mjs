/** @type {import('next').NextConfig} */
const nextConfig = {
  // Desktop surface = a fully static tree loaded from nutribuddy://app/.
  // `output: "export"` rejects route handlers, which is why stage-ui.mjs removes
  // app/api/ from the staged copy before building (RFC 0019 D3).
  output: "export",
  // Directory-style export (chat/index.html) so the protocol router can resolve
  // /chat/ → chat/index.html without guessing file names.
  trailingSlash: true,
  reactStrictMode: true,
  // The export target has no image optimization server.
  images: { unoptimized: true },
  // The staged tree intentionally lacks app/api and .eslintrc; linting the
  // desktop export is not what this build is for (root `npm run lint` still
  // covers the real app).
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
