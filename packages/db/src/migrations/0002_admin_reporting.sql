CREATE TABLE "cleanup_review" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"reference" text NOT NULL,
	"project" text,
	"person_uuid" uuid,
	"checkout_proof" text,
	"cancellation_key" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "cleanup_review_checkout_proof_unique" UNIQUE("checkout_proof"),
	CONSTRAINT "cleanup_review_cancellation_key_unique" UNIQUE("cancellation_key")
);
--> statement-breakpoint
CREATE TABLE "registration_fact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"verified_at" timestamp with time zone,
	"live" boolean NOT NULL,
	"internal" boolean NOT NULL,
	"analytics_eligible" boolean DEFAULT false NOT NULL,
	"origin" text NOT NULL,
	"method" text,
	"platform" text NOT NULL,
	CONSTRAINT "registration_fact_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "registration_fact_origin" CHECK ("registration_fact"."origin" in ('self', 'managed', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "report_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"scope" text NOT NULL,
	"day" date NOT NULL,
	"digest" text NOT NULL,
	"format" text NOT NULL,
	"rows" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "report_entry" (
	"source" text NOT NULL,
	"scope" text NOT NULL,
	"live" boolean NOT NULL,
	"reference" text NOT NULL,
	"original" text,
	"channel" text NOT NULL,
	"product" text NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(30, 6),
	"currency" text,
	"day" date NOT NULL,
	"occurred_at" timestamp with time zone,
	"user_id" text,
	"batch_id" uuid,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_entry_source_scope_live_reference_pk" PRIMARY KEY("source","scope","live","reference"),
	CONSTRAINT "report_entry_amount" CHECK ("report_entry"."kind" = 'gap' or ("report_entry"."amount" is not null and "report_entry"."amount" > 0 and "report_entry"."currency" is not null and "report_entry"."currency" ~ '^[A-Z]{3}$')),
	CONSTRAINT "report_entry_origin" CHECK (("report_entry"."source" = 'apple' and "report_entry"."user_id" is null and "report_entry"."batch_id" is not null and "report_entry"."occurred_at" is null)
    or ("report_entry"."source" in ('stripe', 'storekit') and "report_entry"."occurred_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "prepaid_order" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "registration_fact" ADD CONSTRAINT "registration_fact_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_entry" ADD CONSTRAINT "report_entry_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_entry" ADD CONSTRAINT "report_entry_batch_id_report_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."report_batch"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cleanup_review_open_idx" ON "cleanup_review" USING btree ("service","created_at") WHERE "cleanup_review"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "registration_fact_cohort_idx" ON "registration_fact" USING btree ("live","origin","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "report_batch_active_day" ON "report_batch" USING btree ("source","scope","day") WHERE "report_batch"."active";--> statement-breakpoint
CREATE INDEX "report_entry_sales_idx" ON "report_entry" USING btree ("live","scope","day","channel","currency");--> statement-breakpoint
CREATE INDEX "report_entry_owner_idx" ON "report_entry" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "report_entry_origin_idx" ON "report_entry" USING btree ("original");