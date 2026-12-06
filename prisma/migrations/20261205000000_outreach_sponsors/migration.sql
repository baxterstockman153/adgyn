-- Outreach ↔ Community Board: a prospect can become a sponsor, and can opt out
-- of further outreach email.
ALTER TABLE "prospects" ADD COLUMN "sponsor_id" TEXT,
ADD COLUMN "unsubscribe_token" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
ADD COLUMN "unsubscribed_at" TIMESTAMP(3);

CREATE UNIQUE INDEX "prospects_sponsor_id_key" ON "prospects"("sponsor_id");
CREATE UNIQUE INDEX "prospects_unsubscribe_token_key" ON "prospects"("unsubscribe_token");

ALTER TABLE "prospects" ADD CONSTRAINT "prospects_sponsor_id_fkey" FOREIGN KEY ("sponsor_id") REFERENCES "smart_sponsors"("id") ON DELETE SET NULL ON UPDATE CASCADE;
