// Provider layer — the vendor-agnostic AI surface (spec §17).
export {
  singleChunkStream,
  type AIMessage,
  type AIProvider,
  type FetchLike,
  type GenerateOptions,
} from './provider/types.js'
export { AnthropicProvider, type AnthropicProviderOptions } from './provider/anthropic.js'
export { OllamaProvider, type OllamaProviderOptions } from './provider/ollama.js'
export {
  OpenAICompatibleProvider,
  type OpenAICompatibleProviderOptions,
} from './provider/openai.js'
export { fetchWithRetry, type RetryOptions } from './provider/http.js'
export { globalSseFetch, parseSseContent, type SseFetch, type SseResponse } from './provider/sse.js'
export {
  createProvider,
  providerEnvFrom,
  providerEnvFromProcess,
  type CreateProviderOptions,
  type ProviderEnv,
  type ProviderName,
} from './provider/factory.js'

// Workflow progress + cancellation (spec §D.1(2)).
export {
  runGeneration,
  generateText,
  withAbort,
  throwIfAborted,
  abortError,
  isAbortError,
  type OnProgress,
  type WorkflowProgress,
  type WorkflowRunOptions,
} from './generate.js'

// Project context — stack/schema/config detection (spec §18, Context Engineering).
export {
  detectProject,
  nodeReader,
  memoryReader,
  type AppFileInfo,
  type CentralPlatformRouteHint,
  type DefaultMemoryStore,
  type DetectedStack,
  type EnvFileInfo,
  type FrameworkSchema,
  type MigrationsInfo,
  type PrismaInfo,
  type PrismaColumn,
  type PrismaRelation,
  type PrismaModel,
  type ProjectContext,
  type ProjectReader,
  type ServerFileInfo,
  type SourceHint,
  type SourceHints,
} from './context/project.js'

// Diagnostics engine (spec §6, Doctor).
export {
  defineRule,
  type Diagnostic,
  type DiagnosticCategory,
  type DoctorRule,
  type Severity,
} from './doctor/types.js'
export { DEFAULT_RULES } from './doctor/rules.js'
export { hasErrors, runDoctor } from './doctor/run.js'
export {
  applyFixEdits,
  fixableIds,
  planFix,
  renderFixes,
  FIXES,
  type FileEdit,
  type FixApplier,
  type FixOutcome,
  type FixStatus,
} from './doctor/fixes.js'

// Analysis report (spec §5, Analyze).
export { analyze, type AnalysisReport } from './analyze/run.js'

// Planning (spec §3, Plan mode) — natural language → architecture plan.
export { createPlan, generatorTargets, parsePlan, withGeneratorEntities, type CreatePlanOptions } from './plan/plan.js'
export { buildPlanContext } from './plan/context.js'
export { BASALT_KNOWLEDGE } from './plan/knowledge.js'
export { ECOSYSTEM_PACKAGES, renderEcosystemCatalog, type EcosystemPackage } from './plan/packages.js'
export { renderPlan, type RenderPlanOptions } from './plan/render.js'
export type {
  ArchitecturePlan,
  PlanEntity,
  PlanField,
  PlanRelation,
  PlanStep,
  PlanStepKind,
} from './plan/types.js'

// Implementation (spec §4 Implement) — execute a plan via the generator + review gate.
export { runMake } from './make/make.js'
export { assertSafePlan, UnsafePlanError } from './plan/identifiers.js'
export { renderMakeResult } from './make/render.js'
export { verifyProject, type VerifyResult } from './make/verify.js'
export {
  canonicalType,
  domainFields,
  injectPrismaFields,
  injectZodFields,
  prismaType,
  zodForField,
  zodValidator,
  type CanonicalType,
} from './make/fields.js'
export { renderPrismaRepository, type RepositoryOptions } from './make/repository.js'
export { permissionList, renderPermissionsFile } from './make/permissions.js'
export { injectOpenApiMeta } from './make/openapi.js'
export {
  externalRelationTargets,
  foreignKey,
  injectPrismaRelations,
  inverseRelationLines,
  relationFieldLines,
  relationForeignKeys,
} from './make/relations.js'
export { injectAuditPlugin, injectAuditService, injectPermissionGuards } from './make/wire.js'
export {
  extractModelBlock,
  mergeModelsIntoSchema,
  runPrismaMigrate,
  runPrismaPush,
  migrationName,
  type ModelBlock,
} from './make/schema.js'
export type {
  MakeOptions,
  MakeResult,
  MakePreview,
  FilePreview,
  Migration,
  ResourceBuild,
  ReviewItem,
  ReviewResult,
  ReviewStatus,
  SchemaMerge,
} from './make/types.js'

// Review agent (spec §19/§20) — LLM critique of the generated code.
export { buildReviewContext, parseReview, reviewImplementation, type ReviewOptions } from './review/review.js'
export { REVIEW_KNOWLEDGE } from './review/knowledge.js'
export { renderAgentReview } from './review/render.js'
export type { AgentReview, ReviewIssue } from './review/types.js'

// Rendering + CLI wiring.
export { renderAnalysis, renderDoctor, type LineWriter } from './render.js'
export { aiCommands, type AiCommandsOptions } from './commands.js'

// Runtime schemas + JSON Schema derivation for the public data contracts (also
// available at the `@basaltkit/ai/schema` subpath).
export {
  PLAN_SCHEMA_VERSION,
  MAKE_SCHEMA_VERSION,
  toJsonSchema,
  ArchitecturePlanSchema,
  MakeResultSchema,
  AnalysisReportSchema,
  ProjectContextSchema,
  AgentReviewSchema,
  DiagnosticSchema,
  DetectedStackSchema,
} from './schema/index.js'
