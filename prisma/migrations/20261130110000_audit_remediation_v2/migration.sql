-- TOTP replay protection and OIDC subject binding
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "lastTotpStep" INTEGER;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "ssoIssuer" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "ssoSubject" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "User_ssoIssuer_ssoSubject_key" ON "User"("ssoIssuer", "ssoSubject");
