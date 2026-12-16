/**
 * Thin Apache-2.0 extension contracts exported by @amalgative/protocol so
 * external or private Cloud / Enterprise modules can plug in policy logic
 * (such as OIDC group-to-role mapping) without coupling or paywalls in the core
 * server packages.
 */
import type { Role } from "./messages.ts";

/** Verified claims extracted from an OpenID Connect ID token. */
export interface OidcClaims {
  sub?: string;
  email: string;
  name: string;
  groups?: string[];
  raw: Readonly<Record<string, unknown>>;
}

/** Context passed alongside verified claims when evaluating access/role policy. */
export interface ClaimsMappingContext {
  issuer: string;
  provider: "oidc";
  workspaceId?: string;
}

/** Outcome returned by a `ClaimsRoleMapper` implementation. */
export interface ClaimsMappingDecision {
  allow: boolean;
  reason?: string;
  role?: Role;
  groups?: string[];
}

/**
 * Optional policy hook evaluated after an OIDC ID token is verified and before
 * minting an `ams_...` session. When configured on the server, returning
 * `{ allow: false }` denies sign-in (HTTP 403), and returning `role` syncs the
 * account's membership role.
 */
export type ClaimsRoleMapper = (
  claims: OidcClaims,
  ctx: ClaimsMappingContext,
) => Promise<ClaimsMappingDecision> | ClaimsMappingDecision;
