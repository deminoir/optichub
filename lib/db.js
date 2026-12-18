"use strict";

const { createClient } = require("@supabase/supabase-js");

let cachedClient = null;

function isDbConfigured() {
  return Boolean(
    process.env.SUPABASE_URL &&
      process.env.SUPABASE_SERVICE_ROLE_KEY &&
      !process.env.SUPABASE_URL.includes("YOUR_PROJECT_REF") &&
      !process.env.SUPABASE_SERVICE_ROLE_KEY.includes("YOUR_SUPABASE")
  );
}

function getSupabase() {
  if (!isDbConfigured()) {
    const err = new Error(
      "Database is not configured. Please set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in environment variables."
    );
    err.status = 503;
    throw err;
  }
  if (!cachedClient) {
    cachedClient = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
  }
  return cachedClient;
}

module.exports = { getSupabase, isDbConfigured };
