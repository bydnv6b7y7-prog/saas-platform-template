CREATE TABLE "admin_audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"before" jsonb,
	"after" jsonb,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_audit_log_resource_type_check" CHECK ("admin_audit_log"."resource_type" IN ('user', 'feature_flag', 'runtime_settings', 'feedback')),
	CONSTRAINT "admin_audit_log_before_check" CHECK ("admin_audit_log"."before" IS NULL OR jsonb_typeof("admin_audit_log"."before") = 'object'),
	CONSTRAINT "admin_audit_log_after_check" CHECK ("admin_audit_log"."after" IS NULL OR jsonb_typeof("admin_audit_log"."after") = 'object'),
	CONSTRAINT "admin_audit_log_metadata_check" CHECK ("admin_audit_log"."metadata" IS NULL OR jsonb_typeof("admin_audit_log"."metadata") = 'object')
);
--> statement-breakpoint
CREATE TABLE "app_client_config" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"values" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "app_client_config_singleton_check" CHECK ("app_client_config"."id" = 1),
	CONSTRAINT "app_client_config_revision_check" CHECK ("app_client_config"."revision" >= 1),
	CONSTRAINT "app_client_config_values_check" CHECK (jsonb_typeof("app_client_config"."values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "app_client_config_audit" (
	"revision" integer PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	CONSTRAINT "app_client_config_audit_revision_check" CHECK ("app_client_config_audit"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "app_feedback" (
	"id" uuid PRIMARY KEY NOT NULL,
	"installation_id" uuid NOT NULL,
	"user_id" text,
	"ip_hash" text NOT NULL,
	"category" text NOT NULL,
	"message" text NOT NULL,
	"contact" text,
	"context" text,
	"diagnostics" jsonb NOT NULL,
	"has_screenshot" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"handled_by" text,
	"handled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_feedback_status_check" CHECK ("app_feedback"."status" IN ('new', 'done')),
	CONSTRAINT "app_feedback_category_check" CHECK ("app_feedback"."category" IN ('bug', 'suggestion', 'other')),
	CONSTRAINT "app_feedback_context_check" CHECK ("app_feedback"."context" IS NULL OR "app_feedback"."context" IN ('purchaseFailed'))
);
--> statement-breakpoint
CREATE TABLE "app_feedback_screenshot" (
	"id" uuid PRIMARY KEY NOT NULL,
	"object_key" text NOT NULL,
	"installation_id" uuid NOT NULL,
	"ip_hash" text NOT NULL,
	"byte_length" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"feedback_id" uuid,
	"attached_at" timestamp with time zone,
	CONSTRAINT "app_feedback_screenshot_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "app_feedback_screenshot_feedback_id_unique" UNIQUE("feedback_id"),
	CONSTRAINT "app_feedback_screenshot_size_check" CHECK ("app_feedback_screenshot"."byte_length" BETWEEN 1 AND 1000000),
	CONSTRAINT "app_feedback_screenshot_attached_check" CHECK ("app_feedback_screenshot"."feedback_id" IS NULL OR "app_feedback_screenshot"."attached_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"issuer" text,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"impersonated_by" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "subscription" (
	"id" text PRIMARY KEY NOT NULL,
	"plan" text NOT NULL,
	"reference_id" text NOT NULL,
	"stripe_customer_id" text,
	"stripe_subscription_id" text,
	"status" text DEFAULT 'incomplete' NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"trial_start" timestamp with time zone,
	"trial_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false,
	"cancel_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"seats" integer,
	"billing_interval" text,
	"stripe_schedule_id" text
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"stripe_customer_id" text,
	"role" text DEFAULT 'user',
	"banned" boolean DEFAULT false,
	"ban_reason" text,
	"ban_expires" timestamp,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feature_flags" (
	"key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"value_type" text DEFAULT 'boolean' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"on_value" jsonb NOT NULL,
	"off_value" jsonb NOT NULL,
	"rules" jsonb NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "feature_flags_revision_check" CHECK ("feature_flags"."revision" >= 1),
	CONSTRAINT "feature_flags_value_type_check" CHECK ("feature_flags"."value_type" IN ('boolean', 'string', 'number', 'json')),
	CONSTRAINT "feature_flags_rules_check" CHECK (jsonb_typeof("feature_flags"."rules") = 'object')
);
--> statement-breakpoint
CREATE TABLE "feature_flags_audit" (
	"flag_key" text NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"before" jsonb,
	"after" jsonb NOT NULL,
	CONSTRAINT "feature_flags_audit_flag_key_revision_pk" PRIMARY KEY("flag_key","revision"),
	CONSTRAINT "feature_flags_audit_revision_check" CHECK ("feature_flags_audit"."revision" >= 1),
	CONSTRAINT "feature_flags_audit_before_check" CHECK ("feature_flags_audit"."before" IS NULL OR jsonb_typeof("feature_flags_audit"."before") = 'object'),
	CONSTRAINT "feature_flags_audit_after_check" CHECK (jsonb_typeof("feature_flags_audit"."after") = 'object')
);
--> statement-breakpoint
CREATE TABLE "iap_account" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"user_id" text,
	"app_account_token" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "iap_admin_action" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"actor_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "iap_admin_action_environment" CHECK ("iap_admin_action"."environment" IN ('Production', 'Sandbox')),
	CONSTRAINT "iap_admin_action_status" CHECK ("iap_admin_action"."status" IN ('pending', 'accepted', 'failed', 'unknown')),
	CONSTRAINT "iap_admin_action_error_code" CHECK ("iap_admin_action"."error_code" IS NULL OR "iap_admin_action"."error_code" IN ('APPLE_REQUEST_REJECTED', 'APPLE_OUTCOME_UNKNOWN'))
);
--> statement-breakpoint
CREATE TABLE "iap_notification" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"notification_uuid" uuid NOT NULL,
	"type" text NOT NULL,
	"subtype" text,
	"signed_payload" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" uuid,
	"lease_expires_at" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "iap_notification_environment" CHECK ("iap_notification"."environment" IN ('Production', 'Sandbox'))
);
--> statement-breakpoint
CREATE TABLE "iap_ownership_audit" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"original_transaction_id" text NOT NULL,
	"from_user_id" text,
	"to_user_id" text NOT NULL,
	"ownership_version" integer NOT NULL,
	"expected_token" uuid,
	"target_token" uuid NOT NULL,
	"operator_user_id" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "iap_audit_environment" CHECK ("iap_ownership_audit"."environment" IN ('Production', 'Sandbox'))
);
--> statement-breakpoint
CREATE TABLE "iap_subscription" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"original_transaction_id" text NOT NULL,
	"user_id" text,
	"claimed_at" timestamp with time zone,
	"ownership_version" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb,
	"last_verified_at" timestamp with time zone,
	"verification_failed_at" timestamp with time zone,
	"last_error" text,
	"version" integer DEFAULT 0 NOT NULL,
	"lease_owner" uuid,
	"lease_expires_at" timestamp with time zone,
	"next_reconcile_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reconcile_attempts" integer DEFAULT 0 NOT NULL,
	"token_sync_mode" text,
	"token_sync_expected_token" uuid,
	"token_sync_target_token" uuid,
	"token_sync_ownership_version" integer,
	"token_sync_audit_id" uuid,
	"token_sync_state" text DEFAULT 'none' NOT NULL,
	"token_sync_attempts" integer DEFAULT 0 NOT NULL,
	"token_sync_next_attempt_at" timestamp with time zone,
	CONSTRAINT "iap_subscription_environment" CHECK ("iap_subscription"."environment" IN ('Production', 'Sandbox')),
	CONSTRAINT "iap_subscription_claimed" CHECK ("iap_subscription"."user_id" IS NULL OR "iap_subscription"."claimed_at" IS NOT NULL),
	CONSTRAINT "iap_subscription_transfer_audit" CHECK ("iap_subscription"."token_sync_mode" IS DISTINCT FROM 'transfer' OR "iap_subscription"."token_sync_audit_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "iap_sync_state" (
	"bundle_id" text NOT NULL,
	"environment" text NOT NULL,
	"window_start" timestamp with time zone,
	"window_end" timestamp with time zone,
	"pagination_token" text,
	"completed_through" timestamp with time zone,
	"coverage_gap_at" timestamp with time zone,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" uuid,
	"lease_expires_at" timestamp with time zone,
	"apple_next_request_at" timestamp with time zone DEFAULT now() NOT NULL,
	"apple_backoff_until" timestamp with time zone,
	CONSTRAINT "iap_sync_state_environment" CHECK ("iap_sync_state"."environment" IN ('Production', 'Sandbox'))
);
--> statement-breakpoint
CREATE TABLE "runtime_settings" (
	"scope" text PRIMARY KEY NOT NULL,
	"values" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "runtime_settings_revision_check" CHECK ("runtime_settings"."revision" >= 1),
	CONSTRAINT "runtime_settings_values_check" CHECK (jsonb_typeof("runtime_settings"."values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "runtime_settings_audit" (
	"scope" text NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	CONSTRAINT "runtime_settings_audit_scope_revision_pk" PRIMARY KEY("scope","revision"),
	CONSTRAINT "runtime_settings_audit_revision_check" CHECK ("runtime_settings_audit"."revision" >= 1),
	CONSTRAINT "runtime_settings_audit_before_check" CHECK (jsonb_typeof("runtime_settings_audit"."before") = 'object'),
	CONSTRAINT "runtime_settings_audit_after_check" CHECK (jsonb_typeof("runtime_settings_audit"."after") = 'object')
);
--> statement-breakpoint
CREATE TABLE "usage_buckets" (
	"subject_hash" text NOT NULL,
	"action" text NOT NULL,
	"window_seconds" integer NOT NULL,
	"bucket_started_at" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"cost_units" double precision DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "usage_buckets_subject_hash_action_window_seconds_bucket_started_at_pk" PRIMARY KEY("subject_hash","action","window_seconds","bucket_started_at"),
	CONSTRAINT "usage_buckets_values_check" CHECK ("usage_buckets"."window_seconds" > 0 AND "usage_buckets"."count" >= 0 AND "usage_buckets"."cost_units" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stored_object" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"user_id" text,
	"object_key" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_length" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	CONSTRAINT "stored_object_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "stored_object_size_check" CHECK ("stored_object"."byte_length" > 0)
);
--> statement-breakpoint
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
CREATE TABLE "note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"attachment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_attachment_id_unique" UNIQUE("attachment_id")
);
--> statement-breakpoint
ALTER TABLE "app_feedback" ADD CONSTRAINT "app_feedback_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_feedback_screenshot" ADD CONSTRAINT "app_feedback_screenshot_feedback_id_app_feedback_id_fk" FOREIGN KEY ("feedback_id") REFERENCES "public"."app_feedback"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "iap_account" ADD CONSTRAINT "iap_account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "iap_subscription" ADD CONSTRAINT "iap_subscription_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "iap_subscription" ADD CONSTRAINT "iap_subscription_token_sync_audit_id_iap_ownership_audit_id_fk" FOREIGN KEY ("token_sync_audit_id") REFERENCES "public"."iap_ownership_audit"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stored_object" ADD CONSTRAINT "stored_object_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_adjustment" ADD CONSTRAINT "prepaid_adjustment_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_ledger" ADD CONSTRAINT "prepaid_ledger_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_refund" ADD CONSTRAINT "prepaid_refund_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_run_lot" ADD CONSTRAINT "prepaid_run_lot_run_id_prepaid_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."prepaid_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_run_lot" ADD CONSTRAINT "prepaid_run_lot_order_id_prepaid_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."prepaid_order"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_subscription_allocation" ADD CONSTRAINT "prepaid_subscription_allocation_run_id_prepaid_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."prepaid_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_subscription_allocation" ADD CONSTRAINT "prepaid_allocation_grant_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."prepaid_subscription_grant"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prepaid_subscription_grant" ADD CONSTRAINT "prepaid_grant_owner_fk" FOREIGN KEY ("live","subscription_id") REFERENCES "public"."prepaid_subscription_owner"("live","subscription_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note" ADD CONSTRAINT "note_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note" ADD CONSTRAINT "note_attachment_id_stored_object_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."stored_object"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_audit_log_created_at_idx" ON "admin_audit_log" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "admin_audit_log_resource_idx" ON "admin_audit_log" USING btree ("resource_type","resource_id","created_at");--> statement-breakpoint
CREATE INDEX "admin_audit_log_actor_idx" ON "admin_audit_log" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_created_idx" ON "app_feedback" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_status_created_idx" ON "app_feedback" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_installation_created_idx" ON "app_feedback" USING btree ("installation_id","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_ip_created_idx" ON "app_feedback" USING btree ("ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_screenshot_installation_created_idx" ON "app_feedback_screenshot" USING btree ("installation_id","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_screenshot_ip_created_idx" ON "app_feedback_screenshot" USING btree ("ip_hash","created_at");--> statement-breakpoint
CREATE INDEX "app_feedback_screenshot_created_idx" ON "app_feedback_screenshot" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "subscription_reference_id_idx" ON "subscription" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_stripe_subscription_id_uidx" ON "subscription" USING btree ("stripe_subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_stripe_customer_id_uidx" ON "user" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "feature_flags_archived_updated_idx" ON "feature_flags" USING btree ("archived","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "iap_account_user_uidx" ON "iap_account" USING btree ("bundle_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "iap_account_token_uidx" ON "iap_account" USING btree ("bundle_id","app_account_token");--> statement-breakpoint
CREATE INDEX "iap_admin_action_scope_created_idx" ON "iap_admin_action" USING btree ("bundle_id","environment","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "iap_notification_uuid_uidx" ON "iap_notification" USING btree ("bundle_id","environment","notification_uuid");--> statement-breakpoint
CREATE INDEX "iap_notification_pending_idx" ON "iap_notification" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "iap_audit_version_uidx" ON "iap_ownership_audit" USING btree ("bundle_id","environment","original_transaction_id","ownership_version");--> statement-breakpoint
CREATE INDEX "iap_audit_chain_idx" ON "iap_ownership_audit" USING btree ("bundle_id","environment","original_transaction_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "iap_subscription_chain_uidx" ON "iap_subscription" USING btree ("bundle_id","environment","original_transaction_id");--> statement-breakpoint
CREATE INDEX "iap_subscription_user_idx" ON "iap_subscription" USING btree ("bundle_id","environment","user_id");--> statement-breakpoint
CREATE INDEX "iap_subscription_reconcile_idx" ON "iap_subscription" USING btree ("next_reconcile_at");--> statement-breakpoint
CREATE INDEX "iap_subscription_token_pending_idx" ON "iap_subscription" USING btree ("token_sync_next_attempt_at") WHERE "iap_subscription"."token_sync_state" IN ('pending', 'writing', 'verify_pending');--> statement-breakpoint
CREATE UNIQUE INDEX "iap_sync_state_scope_uidx" ON "iap_sync_state" USING btree ("bundle_id","environment");--> statement-breakpoint
CREATE INDEX "usage_buckets_expiry_idx" ON "usage_buckets" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "stored_object_user_purpose_idx" ON "stored_object" USING btree ("user_id","purpose");--> statement-breakpoint
CREATE INDEX "stored_object_created_idx" ON "stored_object" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "prepaid_adjustment_order_idx" ON "prepaid_adjustment" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "prepaid_sync_due_idx" ON "prepaid_order" USING btree ("live","next_check_at");--> statement-breakpoint
CREATE INDEX "prepaid_order_owner_idx" ON "prepaid_order" USING btree ("live","user_id","paid_at");--> statement-breakpoint
CREATE INDEX "prepaid_refund_order_idx" ON "prepaid_refund" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "prepaid_run_deadline_idx" ON "prepaid_run" USING btree ("deadline") WHERE state='held';--> statement-breakpoint
CREATE INDEX "prepaid_run_owner_idx" ON "prepaid_run" USING btree ("live","user_id","created_at");--> statement-breakpoint
CREATE INDEX "prepaid_run_lot_order_idx" ON "prepaid_run_lot" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "prepaid_allocation_grant_idx" ON "prepaid_subscription_allocation" USING btree ("grant_id");--> statement-breakpoint
CREATE INDEX "prepaid_subscription_user_idx" ON "prepaid_subscription_owner" USING btree ("live","user_id");--> statement-breakpoint
CREATE INDEX "note_user_created_idx" ON "note" USING btree ("user_id","created_at");