CREATE TABLE "prepaid_adjustment" (
	"live" boolean NOT NULL,
	"external_id" text NOT NULL,
	"order_id" uuid NOT NULL,
	"closed_at" timestamp with time zone,
	"kind" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepaid_adjustment_live_external_id_pk" PRIMARY KEY("live","external_id"),
	CONSTRAINT "prepaid_adjustment_valid" CHECK ("prepaid_adjustment"."amount_cents">0 AND "prepaid_adjustment"."kind" IN ('dispute','refund') AND "prepaid_adjustment"."state" IN ('pending','succeeded','failed'))
);
--> statement-breakpoint
CREATE TABLE "prepaid_closed_wallet" (
	"live" boolean NOT NULL,
	"owner_key" text NOT NULL,
	CONSTRAINT "prepaid_closed_wallet_live_owner_key_pk" PRIMARY KEY("live","owner_key")
);
--> statement-breakpoint
CREATE TABLE "prepaid_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reference" text NOT NULL,
	"units" numeric(38, 0) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepaid_ledger_order_id_kind_reference_unique" UNIQUE("order_id","kind","reference"),
	CONSTRAINT "prepaid_ledger_values" CHECK (("prepaid_ledger"."kind" IN ('grant','refund_return','adjustment_return') AND "prepaid_ledger"."units">0) OR ("prepaid_ledger"."kind" IN ('consumption','refund','adjustment') AND "prepaid_ledger"."units"<0))
);
--> statement-breakpoint
CREATE TABLE "prepaid_order" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"live" boolean NOT NULL,
	"request_key" text NOT NULL,
	"price_version" text NOT NULL,
	"currency" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"points" numeric(38, 0) NOT NULL,
	"customer_id" text,
	"session_id" text,
	"intent_id" text,
	"paid_at" timestamp with time zone,
	"next_check_at" timestamp with time zone DEFAULT now() + interval '5 minutes' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepaid_order_live_user_id_request_key_unique" UNIQUE("live","user_id","request_key"),
	CONSTRAINT "prepaid_order_live_session_id_unique" UNIQUE("live","session_id"),
	CONSTRAINT "prepaid_order_live_intent_id_unique" UNIQUE("live","intent_id"),
	CONSTRAINT "prepaid_order_value" CHECK ("prepaid_order"."points" > 0 AND "prepaid_order"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "prepaid_refund" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"live" boolean NOT NULL,
	"user_id" text NOT NULL,
	"request_key" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"units" numeric(38, 0) NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"stripe_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prepaid_refund_live_user_id_request_key_unique" UNIQUE("live","user_id","request_key"),
	CONSTRAINT "prepaid_refund_live_stripe_id_unique" UNIQUE("live","stripe_id"),
	CONSTRAINT "prepaid_refund_valid" CHECK ("prepaid_refund"."amount_cents">0 AND "prepaid_refund"."units">=0 AND "prepaid_refund"."state" IN ('pending','succeeded','failed'))
);
--> statement-breakpoint
CREATE TABLE "prepaid_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"live" boolean NOT NULL,
	"user_id" text NOT NULL,
	"request_key" text NOT NULL,
	"digest" text NOT NULL,
	"quote" jsonb NOT NULL,
	"state" text DEFAULT 'held' NOT NULL,
	"maximum" numeric(38, 0) NOT NULL,
	"charged" numeric(38, 0) DEFAULT '0' NOT NULL,
	"answer" text,
	"receipt" jsonb,
	"receipt_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL,
	CONSTRAINT "prepaid_run_live_user_id_request_key_unique" UNIQUE("live","user_id","request_key"),
	CONSTRAINT "prepaid_run_live_receipt_key_unique" UNIQUE("live","receipt_key"),
	CONSTRAINT "prepaid_run_values" CHECK ("prepaid_run"."maximum">0 AND "prepaid_run"."charged">=0 AND "prepaid_run"."charged"<="prepaid_run"."maximum" AND "prepaid_run"."state" IN ('held','released','settled'))
);
--> statement-breakpoint
CREATE TABLE "prepaid_run_lot" (
	"run_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"units" numeric(38, 0) NOT NULL,
	"sequence" integer NOT NULL,
	CONSTRAINT "prepaid_run_lot_run_id_order_id_pk" PRIMARY KEY("run_id","order_id"),
	CONSTRAINT "prepaid_run_lot_positive" CHECK ("prepaid_run_lot"."units">0)
);
--> statement-breakpoint
ALTER TABLE "prepaid_adjustment" ADD CONSTRAINT "prepaid_adjustment_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_ledger" ADD CONSTRAINT "prepaid_ledger_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_refund" ADD CONSTRAINT "prepaid_refund_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_run_lot" ADD CONSTRAINT "prepaid_run_lot_run_id_prepaid_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."prepaid_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_run_lot" ADD CONSTRAINT "prepaid_run_lot_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prepaid_adjustment_order_idx" ON "prepaid_adjustment" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "prepaid_sync_due_idx" ON "prepaid_order" USING btree ("live","next_check_at");--> statement-breakpoint
CREATE INDEX "prepaid_order_owner_idx" ON "prepaid_order" USING btree ("live","user_id","paid_at");--> statement-breakpoint
CREATE INDEX "prepaid_refund_order_idx" ON "prepaid_refund" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "prepaid_run_deadline_idx" ON "prepaid_run" USING btree ("deadline") WHERE state='held';--> statement-breakpoint
CREATE INDEX "prepaid_run_owner_idx" ON "prepaid_run" USING btree ("live","user_id","created_at");--> statement-breakpoint
CREATE INDEX "prepaid_run_lot_order_idx" ON "prepaid_run_lot" USING btree ("order_id");