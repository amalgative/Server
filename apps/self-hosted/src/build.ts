/**
 * Build identity for packaged Amalgative Server artifacts (Apache-2.0 open source).
 */
import pkg from "../package.json" with { type: "json" };

export const SERVER_VERSION: string = pkg.version;

/** What `tools/package-server.mjs` bakes into a packaged build. */
export interface PackagedBuild {
  channel: "release";
  /** The day this build was packaged, `YYYY-MM-DD` (UTC). */
  releasedOn: string;
  /**
   * `zip` — per-OS download: settings live in `server.env` beside the bundle,
   * data in `data/` beside it, whatever the working directory.
   * `docker` — container image: settings in `$AMED_DATA_DIR/server.env` (the volume).
   */
  layout: "zip" | "docker";
}

declare global {
  var __AMED_SERVER_BUILD__: PackagedBuild | undefined;
}

/** `null` in a source checkout; object in an esbuild-bundled release. */
export const PACKAGED: PackagedBuild | null = globalThis.__AMED_SERVER_BUILD__ ?? null;

/** Documentation & releases landing page. */
export const SERVER_DOWNLOAD_URL = "https://amalgative.com/software/server/";
