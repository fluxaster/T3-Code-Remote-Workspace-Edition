# T3 Code Self-Hosted Remote Control Relay Templates

Self-hosted relay templates for controlling your local T3 Code Desktop (including any Remote Workspace sessions connected from it) from a phone browser (PWA) or the native T3 Code Android/iOS app — with **direct IP + Let's Encrypt short-lived IP TLS** or **custom domain HTTPS**, and **no public IP required on your PC**.

## Architecture

```text
Phone (Android App / Mobile PWA)
  │  HTTPS / WSS (TLS 1.2+, Let's Encrypt IP or Domain cert)
  ▼
Your Relay VPS (HAProxy or Nginx, public port e.g. 52010 or 443)
  │  127.0.0.1:18799 (loopback only, never public)
  ▼
frpc STCP Visitor ──► frps (:7000) ◄── frpc STCP Client (Your PC)
                                            │
                                            ▼
                                 PC T3 Code Desktop (127.0.0.1:3773)
                                            │ (optional)
                                            ▼
                                 Remote Workspace Host (Claude / Codex / Agy)
```

## Files

- `frps.toml.example` — Relay server `frps` configuration (STCP enabled).
- `frpc-server-visitor.toml.example` — Relay-side loopback `frpc` STCP visitor (`127.0.0.1:18799`).
- `frpc-pc-client.toml.example` — PC-side `frpc` STCP client forwarding to `127.0.0.1:3773`.
- `haproxy-tls.cfg.example` — HAProxy TLS/WSS edge with auth rate-limiting, `Host`/`X-Forwarded-*` preservation, and 24h WebSocket tunnel timeout.
- `nginx-tls.conf.example` — Nginx alternative reverse proxy config with equivalent rules.
- `scripts/setup-relay-linux.sh` — Parameterized Linux VPS installer (systemd services + optional certbot renew hook).
- `scripts/setup-pc-tunnel.ps1` — Parameterized Windows background STCP tunnel setup (silent startup, no admin required).
- `scripts/setup-pc-tunnel.sh` — Parameterized macOS/Linux PC STCP tunnel helper.

See [`../../docs/REMOTE_CONTROL_GUIDE.md`](../../docs/REMOTE_CONTROL_GUIDE.md) for the complete step-by-step guide.
