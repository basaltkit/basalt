export { moduleName, names, type Names } from './names.js'
export { moduleFile, type ModuleArtifact, type GeneratedFile, type TenantMode } from './templates.js'
export {
  GENERATORS,
  generate,
  generateResource,
  writeGenerated,
  appendPrismaModel,
  PRISMA_SCHEMA,
  addSqliteMigration,
  SQLITE_DATABASE,
  registerResourceInApp,
  serviceSiblingsExist,
  expectedSiblings,
  missingSiblings,
  missingSiblingsWarning,
  FileExistsError,
  type GeneratorKind,
  type GeneratorOptions,
  type PrismaClientRef,
  type WriteOptions,
  type AppRegistration,
  type SqliteMigrationResult,
} from './generate.js'
export { generatorCommands } from './commands.js'
export { addField, parseFieldSpec, FieldSpecError, FIELD_TYPES, type FieldSpec, type FieldType, type AddFieldResult } from './field.js'
export { parsePrismaSchema, PRISMA_SCALAR_TYPES, type PrismaSchemaInfo, type SchemaModel, type SchemaField, type SchemaRelation } from './prisma-schema.js'
export { buildModelFields, renderModelFields, writeModelFields, DEFAULT_MODEL_FIELDS_OUT, type ModelFieldsOptions, type ModelFieldsResult } from './model-fields.js'
export { planCrud, crudFields, crudOptions, CrudModelError, type CrudPlan } from './crud.js'
export { DEFAULT_RESOURCE_FIELDS, type ResourceField } from './resource-fields.js'
export { runGenerateBin } from './generate-bin.js'
