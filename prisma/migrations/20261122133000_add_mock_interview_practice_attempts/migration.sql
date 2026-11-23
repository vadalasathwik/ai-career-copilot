CREATE TABLE "MockInterviewPracticeAttempt" (
    "id" SERIAL NOT NULL,
    "sessionId" TEXT NOT NULL,
    "originalTurnId" INTEGER NOT NULL,
    "submissionId" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "feedback" JSONB NOT NULL,
    "search" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MockInterviewPracticeAttempt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MockInterviewPracticeAttempt_sessionId_submissionId_key" ON "MockInterviewPracticeAttempt"("sessionId", "submissionId");
CREATE INDEX "MockInterviewPracticeAttempt_sessionId_createdAt_idx" ON "MockInterviewPracticeAttempt"("sessionId", "createdAt");
CREATE INDEX "MockInterviewPracticeAttempt_originalTurnId_idx" ON "MockInterviewPracticeAttempt"("originalTurnId");

ALTER TABLE "MockInterviewPracticeAttempt" ADD CONSTRAINT "MockInterviewPracticeAttempt_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "MockInterviewSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MockInterviewPracticeAttempt" ADD CONSTRAINT "MockInterviewPracticeAttempt_originalTurnId_fkey" FOREIGN KEY ("originalTurnId") REFERENCES "MockInterviewTurn"("id") ON DELETE CASCADE ON UPDATE CASCADE;
