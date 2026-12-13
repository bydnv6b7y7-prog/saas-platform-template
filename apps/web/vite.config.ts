import dns from "node:dns";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig, loadEnv, type Plugin } from "vite";

// Bind IPv4 loopback first when resolving "localhost" so local proxies and IPv4 clients connect
// reliably while Vite still displays http://localhost:<port>/ matching CORS_ORIGIN.
dns.setDefaultResultOrder("ipv4first");

function canonicalLoopbackOriginPlugin(viteWebUrl?: string): Plugin {
  let canonicalOrigin: string | null = null;
  let alternateHostWithPort: string | null = null;

  if (viteWebUrl) {
    try {
      const parsed = new URL(viteWebUrl);
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        canonicalOrigin = parsed.origin;
        const altHost = parsed.hostname === "localhost" ? "127.0.0.1" : "localhost";
        const port = parsed.port || "80";
        alternateHostWithPort = `${altHost}:${port}`;
      }
    } catch {
      // Ignore malformed URL
    }
  }

  return {
    name: "canonical-loopback-origin",
    apply: "serve",
    configureServer(server) {
      if (!canonicalOrigin || !alternateHostWithPort) return;
      const targetOrigin = canonicalOrigin;
      const matchHost = alternateHostWithPort;
      server.middlewares.use((req, res, next) => {
        if (
          req.method === "GET" &&
          req.headers.host?.toLowerCase() === matchHost &&
          req.headers.accept?.includes("text/html") &&
          req.url?.startsWith("/") &&
          !req.url.startsWith("//")
        ) {
          res.statusCode = 302;
          res.setHeader("Location", `${targetOrigin}${req.url}`);
          res.end();
          return;
        }
        next();
      });
    },
  };
}

function resolveWebDevPort(viteWebUrl?: string): number {
  if (!viteWebUrl) return 3001;
  try {
    const parsed = Number(new URL(viteWebUrl).port);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  } catch {
    // Ignore malformed URL and fall back to default port
  }
  return 3001;
}

export default defineConfig(({ mode }) => {
  const viteEnv = loadEnv(mode, process.cwd(), "VITE_");
  return {
    server: {
      host: viteEnv.VITE_DEV_HOST?.trim() || "localhost",
      port: resolveWebDevPort(viteEnv.VITE_WEB_URL),
      strictPort: true,
      // Extra hosts allowed to reach the dev server, e.g. an HTTPS tunnel that keeps OAuth callbacks
      // and cookies on one origin: VITE_DEV_ALLOWED_HOSTS=dev.example.com,other.example.com
      allowedHosts: viteEnv.VITE_DEV_ALLOWED_HOSTS?.split(",")
        .map((host) => host.trim())
        .filter(Boolean),
    },
    resolve: {
      tsconfigPaths: true,
    },
    plugins: [
      canonicalLoopbackOriginPlugin(viteEnv.VITE_WEB_URL),
      tailwindcss(),
      tanstackStart(),
      nitro({
        preset: "bun",
        compressPublicAssets: {
          gzip: true,
          brotli: true,
        },
        routeRules: {
          "/assets/**": {
            headers: {
              "cache-control": "public, max-age=31536000, immutable",
            },
          },
        },
      }),
      viteReact(),
    ],
  };
});
