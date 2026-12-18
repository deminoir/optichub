-- ============================================================================
-- OpticHub — Persistent PostgreSQL Database Schema (Supabase)
-- Three-Model Object Detection Platform (M1: Screwdriver, M2: Shirt, M3: Shorts)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. USERS TABLE (Authentication & Role-Based Access Control)
CREATE TABLE IF NOT EXISTS public.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

-- 2. DETECTIONS TABLE (Persistent Detection History, Counts, Inference Timing & Analytics)
CREATE TABLE IF NOT EXISTS public.detections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL CHECK (model_id IN ('screwdriver', 'shirt', 'shorts', 'all')),
  model_title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'upload' CHECK (source_type IN ('upload', 'batch', 'camera', 'sample')),
  image_name TEXT NOT NULL,
  image_width INTEGER,
  image_height INTEGER,
  confidence_threshold NUMERIC(4, 2) NOT NULL DEFAULT 0.50,
  inference_time_ms NUMERIC(10, 2) NOT NULL DEFAULT 0,
  total_objects INTEGER NOT NULL DEFAULT 0,
  class_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  detections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  no_object_detected BOOLEAN NOT NULL DEFAULT FALSE,
  thumbnail_data TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. FEEDBACK TABLE (Incorrect Detection / Missed Object Reports linked to Detection ID)
CREATE TABLE IF NOT EXISTS public.feedback (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  detection_id UUID NOT NULL REFERENCES public.detections(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  issue_type TEXT NOT NULL CHECK (issue_type IN ('incorrect_label', 'false_positive', 'missed_object', 'inaccurate_box', 'other')),
  expected_label TEXT,
  notes TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewed', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- INDEXES FOR FAST SEARCH, FILTERING & ANALYTICS
CREATE INDEX IF NOT EXISTS idx_detections_user_created ON public.detections (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_detections_model_id ON public.detections (model_id);
CREATE INDEX IF NOT EXISTS idx_detections_created_at ON public.detections (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_detection_id ON public.feedback (detection_id);
CREATE INDEX IF NOT EXISTS idx_feedback_user_id ON public.feedback (user_id);

-- ACCESS RULES (Row Level Security)
-- Direct unauthenticated browser access via the Supabase anon key is denied by default.
-- All authenticated API operations pass through the OpticHub Node.js backend, which verifies
-- signed JWT tokens and enforces user/admin role checks before executing queries via service_role.
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback ENABLE ROW LEVEL SECURITY;

-- Explicit table grants for Supabase service_role (used by the OpticHub Node.js server)
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.users, public.detections, public.feedback TO service_role;

