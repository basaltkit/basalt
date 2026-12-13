-- academic module: courses.
-- CreateEnum
CREATE TYPE "academic_degree_level" AS ENUM ('bachelor', 'master', 'doctorate');

-- CreateEnum
CREATE TYPE "academic_course_status" AS ENUM ('active', 'inactive');

-- CreateTable
CREATE TABLE "academic_courses" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(2000),
    "degree_level" "academic_degree_level" NOT NULL,
    "duration_years" SMALLINT NOT NULL,
    "status" "academic_course_status" NOT NULL DEFAULT 'active',
    "deactivated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "academic_courses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "academic_courses_code_key" ON "academic_courses"("code");

-- CreateIndex
CREATE INDEX "academic_courses_status_code_idx" ON "academic_courses"("status", "code");

-- CreateIndex
CREATE INDEX "academic_courses_degree_level_status_idx" ON "academic_courses"("degree_level", "status");

-- Domain invariants Prisma cannot express: enforced by the database too, so no
-- writer (script, other module, manual SQL) can bypass the API's validation.
ALTER TABLE "academic_courses"
  ADD CONSTRAINT "academic_courses_duration_years_check" CHECK ("duration_years" BETWEEN 1 AND 10),
  ADD CONSTRAINT "academic_courses_code_format_check" CHECK ("code" ~ '^[A-Z0-9][A-Z0-9-]{1,19}$'),
  ADD CONSTRAINT "academic_courses_name_not_blank_check" CHECK (length(btrim("name")) > 0),
  ADD CONSTRAINT "academic_courses_deactivated_at_check" CHECK (("status" = 'inactive') = ("deactivated_at" IS NOT NULL));
