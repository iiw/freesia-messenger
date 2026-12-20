// A static site: every page is built ahead as HTML (one per language), so
// any static host serves it from its cache; nothing runs on a server.
export default {
  output: 'export',
  trailingSlash: true,
  images: { unoptimized: true },
  poweredByHeader: false,
};
