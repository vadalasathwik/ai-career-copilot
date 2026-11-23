CREATE TYPE "MockInterviewSessionStatus" AS ENUM ('ACTIVE', 'COMPLETED');
CREATE TYPE "MockInterviewTurnType" AS ENUM ('ORIGINAL', 'FOLLOW_UP');

CREATE TABLE "MockInterviewSession" (
    "id" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "resumeId" INTEGER NOT NULL,
    "jobDescription" TEXT NOT NULL,
    "role" TEXT,
    "company" TEXT,
    "questions" JSONB NOT NULL,
    "currentQuestionIndex" INTEGER NOT NULL DEFAULT 0,
    "currentPrompt" TEXT NOT NULL,
    "turnType" "MockInterviewTurnType" NOT NULL DEFAULT 'ORIGINAL',
    "status" "MockInterviewSessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MockInterviewSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MockInterviewTurn" (
    "id" SERIAL NOT NULL,
    "sessionId" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "turnType" "MockInterviewTurnType" NOT NULL,
    "feedback" JSONB NOT NULL,
    "search" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MockInterviewTurn_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MockInterviewTurn_sessionId_submissionId_key" ON "MockInterviewTurn"("sessionId", "submissionId");
CREATE INDEX "MockInterviewSession_userId_resumeId_status_updatedAt_idx" ON "MockInterviewSession"("userId", "resumeId", "status", "updatedAt");
CREATE INDEX "MockInterviewTurn_sessionId_createdAt_idx" ON "MockInterviewTurn"("sessionId", "createdAt");

ALTER TABLE "MockInterviewSession" ADD CONSTRAINT "MockInterviewSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MockInterviewSession" ADD CONSTRAINT "MockInterviewSession_resumeId_fkey" FOREIGN KEY ("resumeId") REFERENCES "Resume"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MockInterviewTurn" ADD CONSTRAINT "MockInterviewTurn_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "MockInterviewSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
