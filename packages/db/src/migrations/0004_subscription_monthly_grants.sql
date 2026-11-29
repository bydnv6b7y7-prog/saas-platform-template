CREATE TABLE "prepaid_subscription_allocation" (
	"run_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"reserved" numeric(38, 0) NOT NULL,
	"charged" numeric(38, 0) DEFAULT '0' NOT NULL,
	"sequence" integer NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "prepaid_subscription_allocation_run_id_grant_id_pk" PRIMARY KEY("run_id","grant_id"),
	CONSTRAINT "prepaid_allocation_values" CHECK ("prepaid_subscription_allocation"."reserved">0 AND "prepaid_subscription_allocation"."charged">=0 AND "prepaid_subscription_allocation"."charged"<="prepaid_subscription_allocation"."reserved")
);
--> statement-breakpoint
CREATE TABLE "prepaid_subscription_grant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"live" boolean NOT NULL,
	"subscription_id" text NOT NULL,
	"invoice_id" text NOT NULL,
	"invoice_starts_at" timestamp with time zone NOT NULL,
	"price_id" text NOT NULL,
	"plan" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"points" numeric(38, 0) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepaid_grant_period_unique" UNIQUE("live","subscription_id","invoice_starts_at","starts_at"),
	CONSTRAINT "prepaid_grant_invoice_unique" UNIQUE("live","invoice_id","starts_at"),
	CONSTRAINT "prepaid_grant_window" CHECK ("prepaid_subscription_grant"."points">0 AND "prepaid_subscription_grant"."invoice_starts_at"<="prepaid_subscription_grant"."starts_at" AND "prepaid_subscription_grant"."starts_at"<"prepaid_subscription_grant"."expires_at")
);
--> statement-breakpoint
CREATE TABLE "prepaid_subscription_owner" (
	"live" boolean NOT NULL,
	"subscription_id" text NOT NULL,
	"user_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "prepaid_subscription_owner_live_subscription_id_pk" PRIMARY KEY("live","subscription_id")
);
--> statement-breakpoint
ALTER TABLE "prepaid_subscription_allocation" ADD CONSTRAINT "prepaid_subscription_allocation_run_id_prepaid_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."prepaid_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_subscription_allocation" ADD CONSTRAINT "prepaid_allocation_grant_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."prepaid_subscription_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_subscription_grant" ADD CONSTRAINT "prepaid_grant_owner_fk" FOREIGN KEY ("live","subscription_id") REFERENCES "public"."prepaid_subscription_owner"("live","subscription_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prepaid_allocation_grant_idx" ON "prepaid_subscription_allocation" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "prepaid_subscription_user_idx" ON "prepaid_subscription_owner" USING btree ("live","user_id");