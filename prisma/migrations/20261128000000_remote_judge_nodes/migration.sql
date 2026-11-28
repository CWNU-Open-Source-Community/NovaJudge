BEGIN;

-- CreateEnum (scoped strictly to current_schema() for multi-schema safety)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'JudgeNodeStatus'
          AND n.nspname = current_schema()
    ) THEN
        CREATE TYPE "JudgeNodeStatus" AS ENUM ('ENABLED', 'DRAINING', 'DISABLED');
    END IF;
END
$$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "judge_nodes" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "tokenPrefix" VARCHAR(16) NOT NULL,
    "status" "JudgeNodeStatus" NOT NULL DEFAULT 'ENABLED',
    "pools" TEXT[] DEFAULT ARRAY['default']::TEXT[],
    "hostname" TEXT,
    "platform" TEXT,
    "arch" TEXT,
    "cpuCount" INTEGER,
    "concurrency" INTEGER,
    "lastIp" TEXT,
    "goJudgeVersion" TEXT,
    "toolchainHash" VARCHAR(64),
    "toolchainInfo" JSONB,
    "lastHeartbeatAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "judge_nodes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "judge_join_tokens" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "pools" TEXT[] DEFAULT ARRAY['default']::TEXT[],
    "maxUses" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "judge_join_tokens_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "contests" ADD COLUMN IF NOT EXISTS "judgePool" TEXT;

-- AlterTable
ALTER TABLE "problems"
    ADD COLUMN IF NOT EXISTS "dataVersion" VARCHAR(64),
    ADD COLUMN IF NOT EXISTS "dataUpdatedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "submissions"
    ADD COLUMN IF NOT EXISTS "judgeNodeId" TEXT,
    ADD COLUMN IF NOT EXISTS "judgeAttemptToken" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "judge_nodes_name_key" ON "judge_nodes"("name");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "judge_nodes_tokenHash_key" ON "judge_nodes"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "judge_join_tokens_tokenHash_key" ON "judge_join_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "submissions_judgeNodeId_idx" ON "submissions"("judgeNodeId");

-- AddForeignKey (scoped strictly to current_schema())
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE c.conname = 'submissions_judgeNodeId_fkey'
          AND n.nspname = current_schema()
    ) THEN
        ALTER TABLE "submissions"
            ADD CONSTRAINT "submissions_judgeNodeId_fkey"
            FOREIGN KEY ("judgeNodeId") REFERENCES "judge_nodes"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END
$$;

COMMIT;
