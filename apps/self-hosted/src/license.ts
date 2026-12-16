/**
 * Open-source entitlement descriptor for Amalgative Server (Apache-2.0).
 *
 * Self-hosted servers run without a license key, without activation, and with
 * no expiry date — from source, ZIP bundles, or Docker.
 */
import type { Entitlement } from "@amalgative/licensing";
import type { SelfHostedConfig } from "./config.ts";
import { PACKAGED, type PackagedBuild } from "./build.ts";

export class LicenseError extends Error {
  readonly hint: string;
  constructor(message: string, hint = "") {
    super(message);
    this.hint = hint;
  }
}

export type LicensePolicy = { kind: "open"; releasedOn?: string };

/** All builds are Apache-2.0 open source with no key check or expiry. */
export function policyFor(build: PackagedBuild | null): LicensePolicy {
  return build ? { kind: "open", releasedOn: build.releasedOn } : { kind: "open" };
}

/** Policy of the running process. */
export const BUILD_POLICY: LicensePolicy = policyFor(PACKAGED);

/** No time-limited beta warnings exist under Apache-2.0. */
export function betaStatusLine(_policy: LicensePolicy = BUILD_POLICY): { warn: boolean; line: string } | null {
  return null;
}

/** Resolve boot entitlement without requiring any license key or `AMED_DEV` flag. */
export function resolveBootLicense(
  _config: SelfHostedConfig,
  _policy: LicensePolicy = BUILD_POLICY,
  nowMs: number = Date.now(),
): Entitlement {
  return {
    tier: "license",
    seats: 1,
    subject: "self-hosted",
    exp: null,
    iat: nowMs,
    iss: "amalgative-apache-2.0",
  };
}
