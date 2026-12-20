-- Legacy and non-generative calls have no known token limit.
ALTER TABLE "ProviderCall"
  ADD COLUMN "maxOutputTokens" INTEGER,
  ADD COLUMN "outputLimitPolicyVersion" INTEGER,
  ADD CONSTRAINT "ProviderCall_output_budget_check" CHECK (
    ("maxOutputTokens" IS NULL AND "outputLimitPolicyVersion" IS NULL) OR
    ("maxOutputTokens" IS NOT NULL AND "maxOutputTokens" > 0 AND
     "outputLimitPolicyVersion" IS NOT NULL AND "outputLimitPolicyVersion" > 0)
  );
