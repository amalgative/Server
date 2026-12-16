# Background Service Templates

Ready-to-use service definitions for running **Amalgative Server** continuously across Linux, macOS, and Windows:

- **Linux (`systemd`):** [amalgative-server.service](amalgative-server.service)
- **macOS (`launchd`):** [com.amalgative.server.plist](com.amalgative.server.plist)
- **Windows:** [install-windows-service.ps1](install-windows-service.ps1)

Before starting as a service, put your environment variables (`AMED_ADMIN_TOKEN`, `AMED_PUBLIC_URL`, `AMED_BACKUP_INTERVAL_HOURS`, etc.) into your env file (`server.env` for packaged ZIP builds, or `/etc/amalgative-server/server.env` for systemd).
