-- Existing hashes represent the shared administrator password, not email credentials.
ALTER TABLE "User" ADD COLUMN "passwordLoginEnabled" BOOLEAN NOT NULL DEFAULT false;
