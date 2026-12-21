# SCloud

**English** · [中文说明](README.md)

> **This is a toy-grade project built purely through AI coding for research and personal interest. Production readiness is not promised.**

A self-hosted private file storage and collaboration system built around four pillars: **file management** (recycle bin, version history), **WebDAV mount**, **public link sharing**, and **directory-level ACL**. Comes with a desktop-style web workspace, a native Android client, and an in-house Office suite.

[![CI](https://github.com/onepotato/SCloud/actions/workflows/ci.yml/badge.svg)](https://github.com/onepotato/SCloud/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Go](https://img.shields.io/badge/Go-1.26-00ADD.svg)](backend/go.mod)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

Stack: Go 1.26 (Gin / GORM / asynq) + vanilla TypeScript (Vite / Lit / Material 3) + Kotlin (Compose). Pluggable storage backends (local / S3-compatible / WebDAV relay) with content-addressed deduplication.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/02-desktop.png" alt="Desktop workspace" width="100%"><br><sub>Desktop-style workspace: windows, icons, wallpaper, global search</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/03-files.png" alt="File manager" width="100%"><br><sub>File manager: folder tree, details panel, SHA-256 checksum</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/04-share.png" alt="Public link sharing" width="100%"><br><sub>Public link sharing: note, password, expiry and download cap</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/06-office.png" alt="Office spreadsheet" width="100%"><br><sub>In-house Office suite: editing a <code>.sxl</code> spreadsheet with formulas</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/05-admin.png" alt="Admin console" width="100%"><br><sub>Admin console: users, roles, status and quota usage</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/01-login.png" alt="Login page" width="100%"><br><sub>Login page: username and password</sub></td>
  </tr>
</table>

## Features

| Area | Capabilities | Docs |
|---|---|---|
| Files | Chunked upload / instant upload / resumable transfer, folder tree, rename & move, recycle bin, version history, SHA-256 checksum, thumbnails | [files.md](docs/features/files.md) · [upload.md](docs/features/upload.md) |
| Permissions | Directory-level ACL (inherit & override), user groups, read / write / manage | [permissions.md](docs/features/permissions.md) |
| Sharing | Public links (password, expiry, max downloads), share inventory and revocation | [share.md](docs/features/share.md) |
| WebDAV | Dedicated mount point usable from OS file managers and third-party clients | [webdav.md](docs/features/webdav.md) |
| Preview & download | Image / audio / video / PDF / text / code preview, read-only `.docx` preview, streaming folder zip, download tokens | [download-preview.md](docs/features/download-preview.md) |
| Office | In-house `.swd` / `.sxl` / `.spt` online editing with multi-user collaboration; `.docx` / `.xlsx` / `.pptx` can all be converted to in-house formats for editing, with reverse export back to native files; `.docx` has browser read-only preview, while native `.xlsx` / `.pptx` preview is not implemented | [office-suite.md](docs/features/office-suite.md) |
| Search | Filename search (API supports type / time / size / extension filters; the `/search` page currently only exposes keyword input); optional Meilisearch index | [search.md](docs/features/search.md) |
| Auth | Username/password, JWT sessions, registration switch, first-admin bootstrap | [auth.md](docs/features/auth.md) |
| Admin | Users / groups / team spaces / storage / appearance / identity providers / org sync / mail / background jobs / settings | [admin.md](docs/features/admin.md) |
| Clients | Responsive web workspace + native Android (Compose) | [mobile.md](docs/architecture/mobile.md) |

## Quick start

One-click on Windows:

```bat
mkdir local-dev\secrets
copy backend\.env.example local-dev\secrets\backend.env
:: set SCLOUD_AUTH_JWT_SECRET and SCLOUD_STORAGE_MASTER_KEY (>= 32 bytes each)
start.bat
```

Web UI at <http://localhost:3000>, backend at <http://localhost:8080> (`GET /health` for status).

Manual start:

```bash
cd backend  && go run ./cmd/scloud              # export the vars from local-dev/secrets/backend.env first
cd frontend && pnpm install && pnpm dev         # pnpm only (pinned via packageManager)
```

First admin: `cd backend && go run ./cmd/scloud create-admin --username admin`. Registration is disabled by default.

## Development

| Component | Requirement |
|---|---|
| Go / Node / pnpm | 1.26.5+ / 20 (`frontend/.nvmrc`) / 11.22 |
| Redis / PostgreSQL | 7 (required) / 16 (bundled `config.yaml` uses PG; the code default is SQLite) |
| JDK | 17 (mobile only) |

Pre-commit checks (same as CI):

```bash
cd backend  && gofmt -l . && go build ./... && go vet ./... && go test ./...
cd frontend && pnpm run check     # tsc x2 + eslint + i18n/architecture gates + vitest
cd office   && npm run type-check
```

## Documentation

Details live in [`docs/`](docs/README.md). Common entry points:

| I want to… | Go to |
|---|---|
| Run the project | [getting-started](docs/getting-started/README.md) |
| Change configuration | [configuration.md](docs/getting-started/configuration.md) |
| Deploy to a server | [deployment.md](docs/getting-started/deployment.md) |
| Understand the architecture | [overview](docs/architecture/overview.md) · [backend](docs/architecture/backend.md) · [data model](docs/architecture/data-model.md) · [frontend](docs/architecture/frontend.md) · [mobile](docs/architecture/mobile.md) |
| Look up feature semantics | [`docs/features/`](docs/features/) (files / upload / sharing / permissions / WebDAV / Office / admin…) |
| Call the API | [api/README.md](docs/api/README.md) + `backend/api/openapi.yaml` |
| Operate and troubleshoot | [`docs/operations/`](docs/operations/) (daemons / monitoring / security / known issues) |
| Write tests | [testing/README.md](docs/testing/README.md) |
| Follow conventions | [conventions.md](docs/development/conventions.md) |

## Project status and support scope

This project is open-sourced following common conventions, but please set expectations first:

| Item | Notes |
|---|---|
| Positioning | A personal, research-driven "pure AI coding" project. Not a product; no commercial support |
| Maintenance | Best-effort. Issues / PRs are read, but no response time or fix schedule is promised |
| Production readiness | **Not promised.** Defaults target a LAN / single machine. Before exposing it publicly, read the [security baseline](docs/operations/security.md), enable HTTPS and add perimeter protection |
| Versioning | No LTS, no fixed release cadence, `main` is latest. Back up the database and storage directory before upgrading; cross-version compatibility is not guaranteed |
| Deployment | Single instance. Multiple instances require shared Redis / PostgreSQL and object storage; never load-tested |
| Verified environment | Windows 10/11, Go 1.26, Node 20 + pnpm 11, Redis 7, PostgreSQL 16, Chrome / Edge latest |
| Not verified | Full Safari / Firefox coverage, iOS client, clustering and high concurrency |
| Security model | Single-tenant self-hosting; not hardened against a malicious server administrator. Perimeter security is your responsibility |
| Known issues | See [known-issues.md](docs/operations/known-issues.md) |

## Contributing

Issues, discussions and PRs are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) first (environment, conventions, CI checklist). Report security issues privately via [SECURITY.md](SECURITY.md) instead of opening a public issue. Participants are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT License](LICENSE). The in-house Office formats (swd/sxl/spt) support online editing and multi-user collaboration; native OOXML supports read-only `.docx` preview, and `.docx` / `.xlsx` / `.pptx` can all be converted to in-house formats for editing with reverse export back to native files (native `.xlsx` / `.pptx` preview is not implemented). Enable HTTPS in production, and never commit or share secrets (`local-dev/secrets/backend.env`, `SCLOUD_STORAGE_MASTER_KEY`).
