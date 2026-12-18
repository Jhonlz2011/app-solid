ALTER TABLE "user" DROP CONSTRAINT "user_company_id_companies_id_fk";
--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_status_check" CHECK ("member"."status" IN ('ACTIVE', 'PENDING', 'SUSPENDED'));