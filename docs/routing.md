# Studio Routing and Lazy-Loading Architecture

This guide defines how OpenMotion Studio organizes workspace pages, semantic path URLs, React Router integration, code splitting, SPA fallback prefixes, and shell dependency boundaries. Follow these rules whenever adding, moving, or modifying a Studio page.

## Directory ownership

All workspace route registration, Data Router wiring, and lazy surface management live under `studio/src/motion/router/` and `shared/spa-routes.ts`:

- `shared/spa-routes.ts` — Shared allowlist of Studio SPA route prefixes (`SPA_ROUTE_PREFIXES`, `STANDALONE_SPA_PREFIXES`) and reserved backend/cloud prefixes (`RESERVED_BACKEND_PREFIXES`). Consumed by `editor-server.ts`, `server.ts`, `studio/vite.dev.config.ts`, `phase1.ts`, `scripts/check-routing.ts`, and Studio routing helpers so local HTTP fallback and client routes never drift.
- `studio/src/motion/router/createAppRouter.tsx` — Shared React Router data route definitions and browser and memory router factories. The standalone SPA mounts Motion and Settings at `/`. An external host mounts Motion routes under its supplied basename. Both connect workspace history to router-managed location state and history indices.
- `studio/src/motion/router/LegacyQueryRedirect.tsx` — Mounted on the root `/` index route to transparently `replace` legacy `/?page=...`, bare `/`, and `/?project=...#project/...` bookmarks onto their canonical semantic paths while preserving orthogonal query parameters (`embed`, `hostChrome`, `templates`, `template`, `project`, `session`, `tracking_context`) and `#project/...` hashes without adding an extra history entry.
- `studio/src/motion/router/lazyPages.ts` — Registers lazy-loaded workspace pages and overlays, defines `LAZY_PAGE_MODULE_PATHS`, and provides intent-based prefetch. The standalone entry supplies its lazy Settings center and 404 through slots using the same registry.
- `studio/src/motion/router/routeRegistry.ts` — Declarative route table (`workspaceRouteRegistry`) defining route IDs, match precedence, `keepAlive` policy, standalone flags, tracking page names, and arrival tracking helpers.
- `studio/src/motion/router/KeepAliveOutlet.tsx` — `useKeepAliveVisited` and `KeepAliveSlot` driven directly by `workspaceRouteRegistry.keepAlive`. KeepAlive routes stay mounted once visited (`hidden` + `aria-hidden` + `inert`); all other routes unmount immediately when inactive.
- `studio/src/motion/router/useWorkspaceBlocker.ts` — React Router `useBlocker`-powered navigation guard for browser history traversal (`POP`) across projects or leaving a busy template library. Preserves Forward/Back history cleanly via `blocker.proceed()` / `blocker.reset()`.
- `studio/src/motion/router/RouteViewport.tsx` — Renders the active workspace surface and KeepAlive slots inside a single always-mounted `<Suspense>` boundary (with per-route `SettingsSurfaceBoundary` error isolation). Keeping `<Suspense>` always mounted allows `WorkspaceFrame`'s `useTransition` to hold the currently visible page painted while the next lazy chunk resolves, eliminating blank screens and skeleton flashes during in-app navigation.
- `studio/src/motion/router/OverlayLayer.tsx` — Renders cross-cutting overlays (template library dialog and standalone card preview) inside an always-mounted `<Suspense fallback={null}>` without coupling them into `WorkspaceFrame.tsx`.

`studio/src/motion/navigation/WorkspaceFrame.tsx` composes Motion's workspace frame, navigation, toasts, and keyboard shortcuts. The standalone SPA's Settings and 404 pages live under `studio/src/legacy-shell/`. The bridge in `studio/src/legacy-host/` supplies them as lazy slots. Never import feature pages statically into `WorkspaceFrame.tsx` or `studio/src/main.tsx`.

## Motion product mount

The [Motion product manifest](../packages/motion/open-design.json) declares the `./App` export of `@opendesignai/motion`. Run `npm run build:motion` to build the ESM entry for host composition. The [package entry](../packages/motion/src/App.ts) exposes `mount(el, ctx)` and uses the [Studio mount implementation](../studio/src/motion/App.tsx), which owns its React root and browser data router. The host supplies the basename, normally `/motion`. On mount, the router resolves legacy bookmarks at that base once. A direct project hash opens the editor. A bookmark with `?page=motion` opens Motion Studio and preserves its hash through template previews and history traversal. It covers the standalone MCP setup page and treats unmatched paths and incorrectly cased static paths as 404s.

The hosted Motion package also publishes `explore-startup.json` with the hero poster and an Explore startup graph. The graph identifies the emitted mount facade, the lazy Explore entry, and their static JavaScript and stylesheet dependencies. Composition resolves these entries again in the host build; the package filenames are not host URLs. Fetch hints for this graph do not execute the Explore module before its normal lazy route import. The editor, MCP pages, native WebMCP registrar, and deferred icon vectors remain outside this graph.

### Private Motion package source maps

`npm run build:motion` (from a Git checkout) writes the runtime package to `packages/motion/dist/` and its hidden source maps to `.artifacts/motion-package-sourcemaps/`. The staging directory is replaced on each written build. Keep it private: neither the maps nor their manifest belong in the npm tarball, shell public tree, remote release, or gateway image.

The staging tree mirrors the relative JS paths in `dist/`. Each `<file>.map` includes the original sources and their content. Its relative source paths are based on the corresponding JS file's directory in the original package output, **not** the staging directory. The private `manifest.json` records the checkout's `sourceCommit` and the SHA-256 of each JS/map pair. A null `mapSha256` identifies a generated-only chunk (for example, a re-export facade, virtual locale module or raw asset wrapper) with no original mapping. Use a clean checkout for release provenance.

A subsequent B4 or remote build must load the sidecar map explicitly with the package JS as its source and verify the hashes against the manifest; hidden maps are not discovered from a URL comment. Rebase relative source paths from the original JS location under `packages/motion/dist/` when relocating the package. These maps are intermediate inputs, not the final deployment maps or Debug IDs. Keep any downstream hidden maps in private staging and preserve the platform's fail-closed public-artifact check. The existing public package does not change its CSS import order or contain map references.

Motion's own routes use the active router, including history replacement and traversal. Requests to the host use `chrome@1` for navigation, settings, and sign-in. Gateway destinations under `/auth`, `/mcp` and `/motion-api` use origin-relative paths. Motion publishes its open project through `projects@1`. When the host asks to leave, Motion drains its existing save queue and confirms the request token. The host asks the user after ten seconds if saves still block departure.

External mounts disable campaigns. The standalone SPA calls the shared mount implementation at `/` with its Settings routes, legacy redirects and campaign behavior. Its local host serves `i18n@1`, `tracking@1` and `chrome@1 setTitle` from the existing Studio locale preference, document metadata and tracking transport, and also connects shell settings and sign-in to the standalone UI, maintains the active project, and supplies the runtime environment in the mount context. Motion reports `page_view` and `studio_load_result` from its router through the SDK tracker; the standalone template guide connects the same tracker to the local tracking segment. Unmounting disposes the router, and the standalone host also disposes its bridge.

Motion renders creative navigation, workspace search, project navigation, and a lightweight 404 fallback. When mounted in the platform, its navigation bar provides slots for branding and shell actions. On the merged site at `/studio/motion`, the shell can set `data-od-site-sidebar="true"` on the element passed to `mount` before mounting. In that case the shell owns site navigation, search and account actions. Motion omits its horizontal header and slots while retaining the editor project panel and tools. The shell must allow startup without header slots in this mode. Other mounts and merged-site mounts without the marker keep the regular header. Hosts without slot support use their regular frame. The standalone entry supplies header branding and actions, connection and desktop update notices, login recovery, Google One Tap, the entitlement host, the launch promotion, and the lazy Settings and 404 surfaces. Hosted settings and navigation across products go through `chrome@1`.

## Temporary Game frontend

The Motion cutover copy lives in [`studio/src/game/`](../studio/src/game/), including Game Studio, the Super Agent prompt page, the Fable showcase, and their feature-owned assets, translations, and tests. Consumers import only [`game/index.ts`](../studio/src/game/index.ts). Game routes and the Explore spotlight load asynchronously. Assets uses lightweight game display and API helpers, so it can render the Games category when enabled without pulling in the bundled template and community catalog.

`npm run check` rejects deep imports from outside Game and checks imports from Game into the rest of Studio against the [Game import baseline](../scripts/boundary/game-import-baseline.tsv). Each row records one import site by source and target. The check covers Vitest module mocks and requires resolvable dynamic imports in Studio and the Motion package. The CI inventory check prevents adding rows to the baseline. Shared contracts, the shell SDK, and design system packages sit outside the Studio import budget. Removing the cutover copy also requires removing its Motion route and navigation wiring, locale registrations, and references in asset verification tooling.

## Canonical URL contract

Every workspace destination has a canonical semantic pathname. Do not add new `/?page=...` query destinations.

| Surface | Canonical URL | Notes |
| --- | --- | --- |
| Explore | `/explore` (filters in `?community=...&medium=...`) | Bare `/` redirects here via `LegacyQueryRedirect`; `/explore/:community` is also accepted on direct load. |
| Motion Studio | `/motion` | Motion Studio landing & template catalog. |
| Focused media generator | `/create/:scene` (optional `?model=...&skill=...&cinemaTemplate=...`) | Unified image/video landing generator (`text-to-image`, `image-edit`, `text-to-video`, `image-to-video`, etc.). |
| Cinema Studio | `/cinema` · `/cinema/:scene` | Cinema Studio landing and scene generator. |
| Design Studio | `/design/:scene` · `/design/projects/:id` | HTML Design Studio scenes (`prototype`, `deck`, `document`, `web-clone`, `projects`) and project editor. Legacy Design image links rewrite to `/create/:scene`. Retired `/create/character` and `/design/character` links open `/create/image-edit`. |
| Sound Studio & Audio tab | `/sound` · `/sound/:tab` · `/audio/:tab` | `/sound` opens Sound Studio home; `/sound/:tab` opens Sound Studio workbench; `/audio/:tab` opens the top-level Audio tab. |
| Specialty studios | `/studios/:studioId` · `/studios/:studioId/:scene` | Covers `shorts`, `marketing`, `explainer`, and `3d` (with optional `?skill=...`). |
| Game Studio | `/studios/game` (optional `?game=...`) | The `/game` shortcut preserves the query and hash. The Fable showcase at `/model-hub/fable-5-2` opens playable games here. |
| Super Agent | `/agent` | The Game Studio prompt page also accepts `/super-agent`. |
| Workflows / Scenarios | `/scenarios` · `/scenarios/:id` | Scenario hub (`?category=...`) and workspace (`?run=...&step=...&mode=agent`). |
| Skills library | `/skills` · `/skills/:id` | Optional `?category=...`. |
| Models & Model Hubs | `/models/:id` · `/model-hub/:id` | Provider-qualified model IDs are URL-encoded in `:id`. |
| Workspace assets | `/assets` · `/assets/:id` | Optional `?version=...` on `/assets/:id`. |
| Brand Kit | `/brand-kit` · `/brand-kit/:id` | Official collection, `mine`, `new`, or a saved kit ID. |
| Settings center | `/settings/:section` (including `/settings/mcp`) | Optional `?provider=...` on `/settings/providers` and `?entry_from=...` while inside Settings. |
| Standalone MCP setup | `/mcp-setup` · `/mcp-setup/:client` | Optional `?host=...&setup=manual&example=...`. Uses `/mcp-setup` because `/mcp` is reserved for the cloud Streamable HTTP MCP protocol endpoint. |
| Motion Editor | `/editor/:projectId?session=...#project/:projectId?...` · `/editor` | Preserves `#project/<id>?v=&t=&tab=...` synchronized with the upstream timeline player. |

### Orthogonal query parameters and legacy compatibility

- **Cross-page overlays and host embeds** remain orthogonal query parameters that compose cleanly on top of any canonical path: `?templates=1`, `?collection=...`, `?view=creators`, `?creator=...`, `?template=...`, `?embed=1`, `?hostChrome=1`, `?tracking_context=...`. Root template/embed links (`/?templates=1&embed=1`, `/?hostChrome=1`) intentionally stay at `/` without redirecting.
- **Hosted Motion** uses the mount basename for both canonical routes and legacy bookmarks. On a `/motion` mount, `/motion/game` and `/motion/?page=game` resolve to `/motion/studios/game`.
- **Legacy bookmarks** (`/?page=...`, bare `/`, `/?project=...#project/...`, `/#project/...`, `/?session=...`) are transparently redirected in place via `LegacyQueryRedirect.tsx` (`replace`), preserving all orthogonal query parameters and `#project/...` hashes.

## Rules for adding or modifying a page

1. **Register lazily via `lazyWithChunkReload`.** Add every new workspace page to `studio/src/motion/router/lazyPages.ts` (including `LAZY_PAGE_MODULE_PATHS`) and mount it through `RouteViewport.tsx` (or `OverlayLayer.tsx` for cross-page overlays). Do not statically import page modules from `WorkspaceFrame.tsx`, `ApplicationChrome.tsx`, or `WorkspaceBreadcrumb.tsx`.
2. **Keep route metadata, SPA prefixes, and Data Router leaves in sync.** When adding a top-level route, update `studio/src/motion/router/routeRegistry.ts`, `studio/src/motion/router/createAppRouter.tsx`, and `shared/spa-routes.ts` together, and emit semantic paths from `workspacePageRouting.ts` instead of introducing new `?page=` parameters.
3. **Extract lightweight metadata before sharing across shell and pages.** If the shell (breadcrumbs, header menus, search) needs labels or constants from a lazy page, place those pure constants in a tiny metadata module (for example `studio/src/motion/runtime/settingsMeta.ts`) instead of importing the page component file.
4. **Keep the shell free of heavy editor parsers and raw locale JSON.** Never import `@hyperframes/parsers` (barrel entry), `studio/src/utils/sourcePatcher.ts`, `studio/src/utils/studioHelpers.ts`, `studio/src/i18n/*.json`, `studio/src/motion/i18n/*.json`, or `studio/src/i18n/sourceCatalog.ts` from shell-reachable modules. Both `scripts/check-routing.ts` (run by `npm run check`) and `studio/src/shellBoundary.test.ts` enforce this boundary in CI and report the exact offending import chain.
5. **KeepAlive allowlist.** Only `editor`, `explore`, and `assets` stay mounted once visited (`hidden` + `aria-hidden` + `inert`) via `KeepAliveSlot`. All other studios unmount when navigated away; preserve user drafts in lightweight in-memory maps (such as `studioDrafts`) rather than expanding KeepAlive without a clear UX requirement.
6. **Reserved backend and cloud prefixes.** Never claim backend or cloud protocol prefixes in `SPA_ROUTE_PREFIXES` or client routes (`scripts/check-routing.ts` and `tests/spa-routes.test.ts` fail CI on any exact, parent, or child prefix collision):
   - `/api`, `/auth`, `/motion-api`, `/design-api`
   - `/mcp` (reserved for cloud Streamable HTTP MCP endpoint; use `/mcp-setup` for frontend MCP pages)
   - `/mcp-ui`, `/connect`, `/sessions`
   - `/editor-assets`, `/guide-assets`, `/design-system`, `/web`
   - `/.well-known`, `/__hyperframes_config`
7. **Root-relative asset paths.** `studio/vite.config.ts` pins `base: '/'`. Keep all HTML, CSS, font, and fetch URLs root-relative (`/...`) rather than relative (`./...`) so nested path routes resolve assets identically.
8. **Shared vs. route-scoped stylesheets.** `studio/src/motion/runtime/MotionAppShell.tsx` loads shared workspace styles eagerly, including `styles/theme.css`, `styles/workspace.css`, and `styles/application.css` in cascade order. The standalone entry also loads `studio/src/styles/legacyShell.css` for its account, settings, and header controls. Keep page-specific CSS strictly prefixed to that page and import it in the page module itself.

## Verification checklist

When touching Studio routes, SPA fallback prefixes, or shell imports:

- Run `npm run check` (executes `scripts/check-routing.ts` and `scripts/check-i18n.ts`), `npm run typecheck:studio`, `npm run typecheck:backend`, `npm run test:studio`, and `npm run build:studio`.
- Run backend SPA fallback & handoff tests: `node --experimental-strip-types --test tests/spa-routes.test.ts tests/server.test.ts tests/preview-handoff.test.ts`.
- Confirm `studio/src/shellBoundary.test.ts` and `studio/src/router/appRouter.test.tsx` pass without weakening any boundary assertions.
- Inspect `studio/build/editor-assets/` to verify new pages emit their own async chunks rather than expanding `index-*.js`.
