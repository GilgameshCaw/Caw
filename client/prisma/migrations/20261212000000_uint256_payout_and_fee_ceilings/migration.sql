ALTER TABLE "MarketplacePayout"
  ALTER COLUMN "amount" TYPE DECIMAL(78,0) USING "amount"::numeric;

ALTER TABLE "Network"
  ALTER COLUMN "withdrawFeeCeiling" DROP DEFAULT,
  ALTER COLUMN "depositFeeCeiling"  DROP DEFAULT,
  ALTER COLUMN "authFeeCeiling"     DROP DEFAULT,
  ALTER COLUMN "mintFeeCeiling"     DROP DEFAULT;

ALTER TABLE "Network"
  ALTER COLUMN "withdrawFeeCeiling" TYPE TEXT USING "withdrawFeeCeiling"::text,
  ALTER COLUMN "depositFeeCeiling"  TYPE TEXT USING "depositFeeCeiling"::text,
  ALTER COLUMN "authFeeCeiling"     TYPE TEXT USING "authFeeCeiling"::text,
  ALTER COLUMN "mintFeeCeiling"     TYPE TEXT USING "mintFeeCeiling"::text;

ALTER TABLE "Network"
  ALTER COLUMN "withdrawFeeCeiling" SET DEFAULT '0',
  ALTER COLUMN "depositFeeCeiling"  SET DEFAULT '0',
  ALTER COLUMN "authFeeCeiling"     SET DEFAULT '0',
  ALTER COLUMN "mintFeeCeiling"     SET DEFAULT '0';
