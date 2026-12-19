// Route paths shared by the Hono registrations and the offline contract generator.
// Keep mount prefixes explicit: /api and /motion-api are not interchangeable.
import { PROJECT_SOURCE_ROUTE } from "../../shared/project-source-url.ts";
import { MOTION_RUNTIME_CONFIG_ROUTE } from "../../shared/spa-routes.ts";

export const motionHttpPaths = {
  ready: "/api/health/ready",
  runtimeConfig: MOTION_RUNTIME_CONFIG_ROUTE,
  legacyRuntimeConfig: "/__hyperframes_config",
  templateCatalog: "/motion-api/template-catalog",
  templates: "/api/templates",
  templateDetail: "/motion-api/templates/:id",
  templateSource: "/api/template-source/:id",
  projectCatalog: "/motion-api/projects",
  renameProject: "/motion-api/projects/:id",
  studioProject: "/api/projects/:id",
  fileSource: PROJECT_SOURCE_ROUTE,
  textEdits: "/api/projects/:id/text-edits",
  orderedTextEdits: "/api/projects/:id/text-edits/batch",
  billingContext: "/motion-api/account/billing-context",
  assetsMount: "/motion-api/assets",
  assets: "/",
  uploadTicket: "/uploads/tickets",
  confirmUpload: "/uploads/:uploadId/confirm",
  completeUpload: "/uploads/:uploadId/complete",
  asset: "/:assetId",
  assetFile: "/:assetId/versions/:versionId/file",
  render: "/api/projects/:id/render",
  renders: "/api/projects/:id/renders",
  renderFile: "/api/render/:jobId/:action{view|download}",
} as const;

export const gameHttpPaths = {
  catalog: "/motion-api/games",
  kits: "/api/games/kits",
} as const;

export const amrHttpPaths = {
  billingContext: "/api/internal/auth/billing-context",
} as const;
