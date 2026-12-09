-- W3.50 (`BA-privacy-07`): the privacy identity fallback must know whether a
-- federated sign-in actually proved a second factor. Written only by the Entra
-- login path; null means "unknown" and never satisfies the fallback.
ALTER TABLE "UserSession" ADD COLUMN "federatedAssurance" VARCHAR(16);
