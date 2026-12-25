ALTER TABLE "model_provider_versions"
  ADD COLUMN "realtime_protocol" text DEFAULT 'none' NOT NULL,
  ADD COLUMN "realtime_ws_url" text,
  ADD COLUMN "realtime_model" text,
  ADD CONSTRAINT "model_provider_versions_realtime_protocol_check" CHECK ((realtime_protocol = ANY (ARRAY['none'::text, 'openai_realtime_ws'::text, 'gemini_live_ws'::text])));
