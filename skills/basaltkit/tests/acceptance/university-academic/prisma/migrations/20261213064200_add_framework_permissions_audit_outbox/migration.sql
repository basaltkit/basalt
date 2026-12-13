-- Framework models merged by `basalt prisma:sync`: permissions, audit, outbox.
-- CreateTable
CREATE TABLE "perm_user_roles" (
    "scope" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,

    CONSTRAINT "perm_user_roles_pkey" PRIMARY KEY ("scope","userId","role")
);

-- CreateTable
CREATE TABLE "perm_user_permissions" (
    "scope" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,

    CONSTRAINT "perm_user_permissions_pkey" PRIMARY KEY ("scope","userId","permission")
);

-- CreateTable
CREATE TABLE "perm_role_permissions" (
    "scope" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "permission" TEXT NOT NULL,

    CONSTRAINT "perm_role_permissions_pkey" PRIMARY KEY ("scope","role","permission")
);

-- CreateTable
CREATE TABLE "perm_temporary_grants" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "permissions" TEXT[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "grantedBy" TEXT,
    "reason" TEXT,

    CONSTRAINT "perm_temporary_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "perm_delegations" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "toUserId" TEXT NOT NULL,
    "permissions" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "perm_delegations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_entries" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" TEXT,
    "actorId" TEXT,
    "tenantId" TEXT,
    "requestId" TEXT,
    "at" TIMESTAMP(3) NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "chain" TEXT,
    "seq" INTEGER,
    "prevHash" TEXT,
    "hash" TEXT,
    "redaction" TEXT,
    "redactedBy" TEXT,
    "nonce" TEXT,

    CONSTRAINT "audit_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" TEXT,
    "tenantId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "publishedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "lockedBy" TEXT,

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "perm_temporary_grants_scope_userId_expiresAt_idx" ON "perm_temporary_grants"("scope", "userId", "expiresAt");

-- CreateIndex
CREATE INDEX "perm_temporary_grants_expiresAt_idx" ON "perm_temporary_grants"("expiresAt");

-- CreateIndex
CREATE INDEX "perm_delegations_scope_toUserId_idx" ON "perm_delegations"("scope", "toUserId");

-- CreateIndex
CREATE INDEX "perm_delegations_scope_fromUserId_idx" ON "perm_delegations"("scope", "fromUserId");

-- CreateIndex
CREATE INDEX "perm_delegations_expiresAt_idx" ON "perm_delegations"("expiresAt");

-- CreateIndex
CREATE INDEX "audit_entries_tenantId_at_idx" ON "audit_entries"("tenantId", "at");

-- CreateIndex
CREATE INDEX "audit_entries_at_idx" ON "audit_entries"("at");

-- CreateIndex
CREATE INDEX "audit_entries_actorId_at_idx" ON "audit_entries"("actorId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "audit_entries_chain_seq_key" ON "audit_entries"("chain", "seq");

-- CreateIndex
CREATE INDEX "outbox_publishedAt_createdAt_idx" ON "outbox"("publishedAt", "createdAt");
