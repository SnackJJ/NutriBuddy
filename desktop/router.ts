// Custom-protocol router for the desktop surface (ADR 0008 §2, RFC 0019 D3).
//
// The renderer is the statically exported Next UI loaded from
// nutribuddy://app/index.html. Its `fetch("/api/…")` calls resolve to
// nutribuddy://app/api/…, land here, and are dispatched to the same host-route
// functions the Next adapters call (src/host/routes/* — D4). Static assets are
// served from desktop/ui-out.
//
// Why a custom protocol instead of a loopback server: no listening port, no
// second trust boundary, no extra process (ADR 0008 §2). The alternative
// fallback — loopback + a random per-launch token — only becomes relevant if
// streaming over protocol.handle stopped working; the D3 smoke verifies it does.
import { app, protocol } from "electron";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// `@/` is rewritten to relative paths by desktop/scripts/build-main.mjs, because
// TypeScript resolves the Next alias for checking but does not emit it.
import type { HostPorts } from "@/host/ports";
import { chat } from "@/host/routes/chat";
import { customMeal } from "@/host/routes/customMeal";
import { getProfile, updateProfile } from "@/host/routes/profile";
import { listMemories, updateMemory } from "@/host/routes/memories";
import { today } from "@/host/routes/today";
import { turnEvents } from "@/host/routes/turnEvents";

export const APP_SCHEME = "nutribuddy";
export const APP_ORIGIN = `${APP_SCHEME}://app`;

/**
 * The local host ports (D10c). Module-level injection because the protocol
 * handler has to be registered before the first window exists, while the ports
 * cannot exist until the PGlite database has finished its 20 migrations.
 * `setHostPorts` is called by the composition root before the main window is
 * loaded; API requests that arrive earlier answer 503 instead of guessing.
 */
let hostPorts: HostPorts | null = null;

export function setHostPorts(ports: HostPorts): void {
  hostPorts = ports;
}

export function getHostPorts(): HostPorts | null {
  return hostPorts;
}

/** Whether the composition root has finished building the local host. */
export function isHostReady(): boolean {
  return hostPorts !== null;
}

/** Diagnostic NDJSON endpoint used by desktop/scripts/smoke-protocol.mjs. */
const STREAM_PROBE_ENV = "NUTRIBUDDY_DESKTOP_STREAM_PROBE";
const REQUEST_LOG_ENV = "NUTRIBUDDY_DESKTOP_LOG_REQUESTS";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  // Next App Router static export ships its RSC payloads as `.txt`. The client
  // router (fetch-server-response.js) compares the content-type for *exact*
  // equality with "text/x-component" when output === "export"; adding a charset
  // makes it fall back to a full document navigation.
  ".txt": "text/x-component",
};

/**
 * Must run before `app.whenReady()`: Electron requires privileged schemes to be
 * registered at startup. `standard` gives relative URLs a real origin;
 * `supportFetchAPI` is what makes `fetch("nutribuddy://app/…")` work at all;
 * `stream` keeps NDJSON responses streaming instead of being buffered.
 */
export function registerNutribuddyScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/**
 * Locate the exported UI tree (desktop/ui-out).
 *
 * Checked in this order so both the dev layout (electron desktop/dist/main.js)
 * and a packaged asar work without hard-coding a platform path:
 *   1. NUTRIBUDDY_UI_DIR — explicit override for tests/debugging
 *   2. <app path>/desktop/ui-out — packaged asar and `electron <dir>` layouts
 *   3. <__dirname>/../ui-out — dev: desktop/dist/main.js → desktop/ui-out
 *   4. <resources>/app.asar.unpacked/desktop/ui-out — D11 asarUnpack layout
 */
export function resolveUiDir(): string | undefined {
  const candidates = [
    process.env.NUTRIBUDDY_UI_DIR,
    path.join(app.getAppPath(), "desktop", "ui-out"),
    path.join(__dirname, "..", "ui-out"),
    path.join(process.resourcesPath, "app.asar.unpacked", "desktop", "ui-out"),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {
      // Not this layout; try the next one.
    }
  }
  return undefined;
}

/** Register the app scheme's request handler. Call after app ready. */
export function registerNutribuddyProtocol(uiDir: string): void {
  protocol.handle(APP_SCHEME, (request) => handleRequest(request, uiDir));
}

function debug(message: string): void {
  if (process.env[REQUEST_LOG_ENV] === "1")
    console.log(`[desktop:protocol] ${message}`);
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// ─── Request dispatch ──────────────────────────────────────────────────

async function handleRequest(
  incoming: Request,
  uiDir: string,
): Promise<Response> {
  const url = new URL(incoming.url);
  debug(`${incoming.method} ${url.pathname}${url.search}`);

  if (url.hostname !== "app") {
    return jsonResponse({ error: "unknown_host" }, 404);
  }

  try {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return await dispatchApi(incoming);
    }

    // Next's App Router asks for the RSC payload either with an `RSC: 1` header
    // or with an `_rsc` query token, depending on the navigation type.
    const wantsRsc =
      incoming.headers.get("rsc") === "1" || url.searchParams.has("_rsc");
    const file = resolveStaticFile(uiDir, url.pathname, wantsRsc);
    if (!file) {
      const fallback = path.join(uiDir, "404.html");
      if (existsSync(fallback)) return serveFile(fallback, 404);
      return new Response("Not found", {
        status: 404,
        headers: { "Content-Type": "text/plain" },
      });
    }
    return serveFile(file, 200);
  } catch (error) {
    console.error(
      `[desktop] protocol request failed (${incoming.method} ${incoming.url})`,
      error,
    );
    return jsonResponse({ error: "desktop_protocol_failure" }, 500);
  }
}

/**
 * Rebuild the incoming request as a same-shape `http://` Request for the host
 * routes. They only ever read the method, pathname/query and the Authorization
 * header, and they must not learn that this surface is not a web server.
 */
async function dispatchApi(incoming: Request): Promise<Response> {
  const ports = hostPorts;
  if (!ports) {
    // The window can load before the database finishes its migrations; API calls
    // that arrive in that window are refused rather than served by no host.
    return jsonResponse({ error: "local_host_not_ready" }, 503);
  }

  const url = new URL(incoming.url);
  const method = incoming.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  const headers = new Headers();
  for (const name of ["authorization", "content-type", "accept"]) {
    const value = incoming.headers.get(name);
    if (value) headers.set(name, value);
  }

  const request = new Request(
    `http://nutribuddy.local${url.pathname}${url.search}`,
    {
      method,
      headers,
      body: hasBody ? await incoming.arrayBuffer() : undefined,
    },
  );

  if (
    process.env[STREAM_PROBE_ENV] === "1" &&
    url.pathname === "/api/desktop/stream-probe"
  ) {
    if (method !== "POST")
      return jsonResponse({ error: "method_not_allowed" }, 405);
    return streamProbeResponse();
  }

  if (url.pathname === "/api/chat") {
    if (method !== "POST")
      return jsonResponse({ error: "method_not_allowed" }, 405);
    return chat(request, ports, { keepAlive: () => {} });
  }

  if (url.pathname === "/api/today") {
    if (method !== "GET")
      return jsonResponse({ error: "method_not_allowed" }, 405);
    return today(request, ports);
  }

  if (url.pathname === "/api/memories") {
    if (method === "GET") return listMemories(request, ports);
    if (method === "POST") return updateMemory(request, ports);
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  if (url.pathname === "/api/profile") {
    if (method === "GET") return getProfile(request, ports);
    if (method === "PUT") return updateProfile(request, ports);
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  if (url.pathname === "/api/custom-meal") {
    if (method !== "POST")
      return jsonResponse({ error: "method_not_allowed" }, 405);
    return customMeal(request, ports);
  }

  const turnEventsMatch = /^\/api\/turns\/([^/]+)\/events$/.exec(url.pathname);
  if (turnEventsMatch) {
    if (method !== "GET")
      return jsonResponse({ error: "method_not_allowed" }, 405);
    const id = decodeURIComponent(turnEventsMatch[1] ?? "");
    return turnEvents(request, ports, { params: { id } });
  }

  if (url.pathname === "/api/account") {
    // Not extracted into src/host yet; account management belongs to the local
    // identity work (RFC 0019 D9). Saying so beats a 404 that looks like a bug.
    return jsonResponse({ error: "desktop_route_not_implemented" }, 501);
  }

  return jsonResponse({ error: "not_found" }, 404);
}

/**
 * NDJSON transport probe: four frames, 250 ms apart. Exists only to prove the
 * renderer receives them one at a time (see smoke-protocol.mjs); it is enabled
 * solely by NUTRIBUDDY_DESKTOP_STREAM_PROBE so a shipped build has no extra
 * endpoint.
 */
function streamProbeResponse(): Response {
  const encoder = new TextEncoder();
  const frameCount = 4;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let index = 0;
      const push = (): void => {
        if (index >= frameCount) {
          controller.close();
          return;
        }
        controller.enqueue(
          encoder.encode(
            JSON.stringify({ type: "probe_frame", index, at: Date.now() }) +
              "\n",
          ),
        );
        index += 1;
        setTimeout(push, 250);
      };
      push();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache, no-store",
    },
  });
}

// ─── Static files ──────────────────────────────────────────────────────

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Resolve a URL pathname to a file inside `uiDir`, or undefined. */
function resolveStaticFile(
  uiDir: string,
  pathname: string,
  wantsRsc: boolean,
): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;

  const segments = decoded.replace(/\\/g, "/").split("/");
  if (segments.some((segment) => segment === "..")) return undefined;

  const relative = segments
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
  const base = path.resolve(uiDir);

  const candidates: string[] = [];
  if (relative === "") {
    // Next requests the RSC payload of the current route with an `RSC: 1` header.
    if (wantsRsc) candidates.push("index.txt");
    candidates.push("index.html");
  } else {
    if (wantsRsc) {
      candidates.push(`${relative}/index.txt`, `${relative}.txt`);
    }
    candidates.push(relative);
    if (path.posix.extname(relative) === "") {
      candidates.push(`${relative}.html`, `${relative}/index.html`);
    }
    if (relative.endsWith("/")) candidates.push(`${relative}index.html`);
  }

  for (const candidate of candidates) {
    const file = path.resolve(base, candidate);
    if (!isInside(base, file)) continue;
    if (isFile(file)) return file;
  }
  return undefined;
}

function isInside(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

function serveFile(file: string, status: number): Response {
  const extension = path.extname(file).toLowerCase();
  const contentType = MIME_TYPES[extension] ?? "application/octet-stream";
  return new Response(readFileSync(file), {
    status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
    },
  });
}
