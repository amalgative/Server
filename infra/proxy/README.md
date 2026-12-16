# HTTPS Reverse-Proxy Templates

Amalgative Server serves plain HTTP/WebSocket (`http://` / `ws://`) by default on port `8788`. When hosting over the public internet—or using **Amalgative Redline Web** (`wss://` and the optional `/pki` Web PKI CORS relay)—terminate HTTPS in front of Amalgative Server.

## Option 1: Caddy (recommended, automatic Let's Encrypt)

Caddy handles TLS certificates, automatic renewal, WebSocket upgrades, `X-Forwarded-*` headers, and streaming large PDF uploads out of the box.

1. Edit `infra/proxy/Caddyfile` and replace `collab.example.com` with your domain.
2. Point your server's `AMED_PUBLIC_URL` at `https://collab.example.com`.
3. Run Caddy:

```bash
caddy run --config infra/proxy/Caddyfile
```

## Option 2: Nginx

Use `infra/proxy/nginx.conf` if you already run Nginx:

1. Replace `collab.example.com` and the `/etc/letsencrypt/live/collab.example.com/{fullchain,privkey}.pem` certificate paths.
2. Adjust `client_max_body_size` if you raise `AMED_MAX_PDF_MB` above the `250` MB default.
3. Reload Nginx (`nginx -t && systemctl reload nginx`).

## Option 3: Tailscale Serve (private tailnet HTTPS)

If your team shares a Tailscale tailnet and does not want a public port open:

```bash
tailscale serve --bg 8788
```

Set `AMED_PUBLIC_URL` to the `https://<node>.<tailnet>.ts.net` URL shown by `tailscale serve status`.

## Redline Web (`wss://` + `/pki` CORS Relay)

Browser clients require TLS (`https://` / `wss://`) when connecting off `localhost`. If your team uses Web PKI signing or timestamping/revocation checks in Redline Web:

1. Terminate HTTPS with Caddy, Nginx, or Tailscale Serve and set `AMED_PUBLIC_URL=https://collab.example.com`.
2. Enable the opt-in PKI relay on Amalgative Server:

```bash
AMED_PKI_RELAY=1
# Optional: restrict CORS to your Redline Web origin instead of '*'
# AMED_PKI_RELAY_ORIGIN=https://redline.example.com
```

3. Point Redline Web's **Web PKI Relay URL** setting to `https://collab.example.com/pki`.
