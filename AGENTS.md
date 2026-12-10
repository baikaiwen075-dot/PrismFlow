# PrismFlow — Codex Engineering Instructions

## Project Goal
PrismFlow is an open-source, cross-platform (Windows + Android) multi-protocol proxy GUI client powered by the `sing-box` core. It combines v2rayN's power-user workflow (universal share-link & multi-format subscription import, TCPing, real connection delay testing, real download speed testing, batch node management) with a modern, clean responsive UI.

## Strict Safety & Privacy Rules
- **NEVER** commit real proxy servers, subscription URLs, IPs, credentials, API keys, private keys, or signing keystores.
- **NEVER** commit prebuilt binary cores (`sing-box.exe`, `libbox.aar`, `*.dll`, `*.so`, `*.apk`, `*.exe`). Binaries are fetched at runtime or during CI builds.
- Keep all tests self-contained using synthetic/mock fixtures (e.g., `example.com`, `127.0.0.1`, fake UUIDs).
- License identifier: `GPL-3.0-or-later` (compatible with `sing-box`).

## Monorepo Layout
- `packages/core` (`@prismflow/core`): Pure TypeScript domain engine — URI parsers/serializers, multi-format subscription parser (Base64, plain URIs, SIP008, Clash YAML, sing-box JSON), `sing-box` JSON config generator, routing rule engine, node dedup/filter/sort, TCPing/real-delay/download-speed test orchestration interfaces and helpers.
- `packages/ui` (`@prismflow/ui`): React 19 + TypeScript + Vite + Tailwind CSS responsive UI for both Windows desktop (sidebar layout) and Android mobile (bottom navigation), plus a clean platform bridge interface (`PrismBridge`) with a realistic browser fallback/mock adapter so the UI works both standalone in browser and inside Electron/Android.
- `apps/desktop` (`@prismflow/desktop`): Electron + Node.js Windows desktop shell — `sing-box` process lifecycle, Clash API client (live traffic/connections/logs), concurrent real-delay & download-speed test runner via ephemeral `sing-box` instance, Windows System Proxy registry/WinINET manager with crash-safe restoration, TUN elevation helper, System Tray, and `sing-box` binary downloader.
- `apps/android`: Capacitor + native Kotlin Android shell — `VpnService` + TUN `ParcelFileDescriptor`, independent `:vpn` process, foreground notification, per-app proxy allow/disallow list (always excluding self), Quick Settings tile, `libbox` adapter, and Gradle project configuration.
- `.github/workflows`: CI (typecheck, unit tests, builds) and automated multi-platform Release (Windows + Android).

## Engineering Standards
- TypeScript `strict: true` everywhere; zero `any` unless justified and isolated at boundary adapters.
- Every parser, config compiler, rule engine, and utility in `packages/core` must have comprehensive Vitest unit tests.
- Keep code modular, readable, and well-typed. Avoid bloated monolithic files.
- Always run verification commands (`npm run typecheck`, `npm test`, `npm run build`) after making changes and fix all errors before finishing.
- Do not modify files outside the assigned phase unless required to fix a broken interface contract.

## Key Reference Documents
- `docs/ARCHITECTURE.md` — Data models, protocol schemas, platform bridge contracts, UI layout.
- `docs/IMPLEMENTATION_PLAN.md` — Phased milestones and acceptance criteria.
