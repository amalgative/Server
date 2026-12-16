# Security Policy

## Reporting a Vulnerability

Please **do not open a public GitHub issue** for security vulnerabilities.
Report security issues privately via [GitHub Security Advisories](https://github.com/amalgative/Server/security/advisories/new) or **security@amalgative.com** with steps to reproduce, affected versions, and impact. We aim to acknowledge reports within 48 hours and coordinate fixes prior to public disclosure.

## Security Architecture & Deployment Notes

- **Default LAN mode vs. Identity mode:** By default (`AMED_AUTH_MODE=off`), self-hosted rooms rely on join codes (`AMED_JOIN_CODE` or per-room codes). Enable Email OTP (`AMED_AUTH_EMAIL=1`) or OIDC SSO (`AMED_OIDC_ISSUER` / `AMED_OIDC_CLIENT_ID`) — optionally with `AMED_AUTH_MODE=required` — whenever cryptographically vouched user identities are needed for Sequence permissions or Draft branch attribution.
- **Credentials & Hashes:** Admin tokens, scoped owner tokens (`amw_...`), Huddle/Plan Room/Draft Space keys, email verification codes, magic-link tokens, and `ams_...` user session tokens are stored hashed in SQLite (`SHA-256` or `scrypt`) and never echoed after creation or logged. Failed `/admin/*` bearer attempts are rate-limited (`429` after 15 failed attempts/minute per IP).
- **SSRF Defenses:** Both the optional Web PKI CORS relay (`AMED_PKI_RELAY=1`) and outbound HMAC webhooks block private LAN, loopback, link-local, CGNAT, and cloud metadata IPs at URL parse time, DNS resolution time (preventing DNS rebinding), and across redirects.
- **TLS & Reverse Proxy:** For any non-localhost deployment, terminate TLS (`wss://` / `https://`) via `AMED_TLS_CERT` + `AMED_TLS_KEY` or a reverse proxy (`infra/proxy/Caddyfile` or `infra/proxy/nginx.conf`).
