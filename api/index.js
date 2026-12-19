"use strict";

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const fs = require("node:fs");
const path = require("node:path");
const { getSupabase, isDbConfigured } = require("../lib/db");
const { signToken, requireAuth, requireAdmin } = require("../lib/auth");

const app = express();

app.use(cors());
app.use(express.json({ limit: "6mb" }));
app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  next();
});

const MODELS_FILE = path.join(__dirname, "..", "data", "models.json");

function loadModelsRegistry() {
  try {
    // Using require() ensures Vercel's serverless tracer always bundles data/models.json
    const models = require("../data/models.json");
    return Array.isArray(models) ? models : [];
  } catch {
    if (!fs.existsSync(MODELS_FILE)) return [];
    return JSON.parse(fs.readFileSync(MODELS_FILE, "utf8"));
  }
}

// ============================================================================
// PUBLIC ENDPOINTS (Health & Model Registry)
// ============================================================================

app.get("/api/health", async (req, res) => {
  const configured = isDbConfigured();
  let hasUsers = false;
  if (configured) {
    try {
      const supabase = getSupabase();
      const { count } = await supabase.from("users").select("id", { count: "exact", head: true });
      hasUsers = (count || 0) > 0;
    } catch {
      /* keep false if unreachable */
    }
  }
  res.json({
    app: "OpticHub",
    status: "ok",
    databaseConfigured: configured,
    hasUsers,
    modelsLoaded: loadModelsRegistry().length,
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/models", (req, res) => {
  try {
    const models = loadModelsRegistry();
    res.json({ models });
  } catch (err) {
    res.status(500).json({ error: "Failed to load model registry." });
  }
});

// ============================================================================
// AUTHENTICATION ENDPOINTS (Feature 2: User Authentication)
// ============================================================================

app.post("/api/auth/register", async (req, res) => {
  try {
    const { full_name, email, password } = req.body || {};
    const cleanName = String(full_name || "").trim();
    const cleanEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");

    if (cleanName.length < 2) {
      return res.status(400).json({ error: "Full name must be at least 2 characters." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid email address." });
    }
    if (rawPassword.length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters long." });
    }

    const supabase = getSupabase();

    // Check duplicate email
    const { data: existing } = await supabase
      .from("users")
      .select("id")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    // First registered user automatically becomes the initial administrator
    const { count: userCount, error: countErr } = await supabase
      .from("users")
      .select("id", { count: "exact", head: true });

    if (countErr) {
      return res.status(500).json({ error: "Database error checking existing users: " + countErr.message });
    }

    const role = (userCount || 0) === 0 ? "admin" : "user";
    const password_hash = await bcrypt.hash(rawPassword, 10);

    const { data: created, error: insertErr } = await supabase
      .from("users")
      .insert({
        full_name: cleanName,
        email: cleanEmail,
        password_hash,
        role,
        is_active: true,
        last_login_at: new Date().toISOString(),
      })
      .select("id, full_name, email, role, is_active, created_at, last_login_at")
      .single();

    if (insertErr) {
      return res.status(500).json({ error: "Failed to create account: " + insertErr.message });
    }

    const token = signToken(created);
    return res.status(201).json({
      token,
      user: created,
      message:
        role === "admin"
          ? "Account created as initial Administrator."
          : "Account created successfully.",
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "Registration failed." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const rawPassword = String(password || "");

    if (!cleanEmail || !rawPassword) {
      return res.status(400).json({ error: "Email and password are required." });
    }

    const supabase = getSupabase();
    const { data: user, error } = await supabase
      .from("users")
      .select("id, full_name, email, password_hash, role, is_active, created_at, last_login_at")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ error: "Database error during login." });
    }
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password." });
    }
    if (!user.is_active) {
      return res.status(403).json({ error: "This account is deactivated. Contact an administrator." });
    }

    const valid = await bcrypt.compare(rawPassword, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const now = new Date().toISOString();
    await supabase.from("users").update({ last_login_at: now }).eq("id", user.id);

    const safeUser = {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      role: user.role,
      is_active: user.is_active,
      created_at: user.created_at,
      last_login_at: now,
    };
    const token = signToken(safeUser);
    return res.json({ token, user: safeUser });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "Login failed." });
  }
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ user: req.user });
});

app.post("/api/auth/logout", (req, res) => {
  res.json({ ok: true, message: "Signed out successfully." });
});

// ============================================================================
// USER MANAGEMENT ENDPOINTS (Feature 3: Admin RBAC)
// ============================================================================

app.get("/api/users", requireAuth, requireAdmin, async (req, res) => {
  try {
    const supabase = getSupabase();
    const { data: users, error } = await supabase
      .from("users")
      .select("id, full_name, email, role, is_active, created_at, last_login_at")
      .order("created_at", { ascending: false });

    if (error) {
      return res.status(500).json({ error: "Failed to load users: " + error.message });
    }

    const { data: dets } = await supabase.from("detections").select("user_id");
    const detCounts = {};
    for (const row of dets || []) {
      detCounts[row.user_id] = (detCounts[row.user_id] || 0) + 1;
    }

    const enriched = (users || []).map((u) => ({
      ...u,
      detection_count: detCounts[u.id] || 0,
    }));

    return res.json({ users: enriched });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.patch("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetId = req.params.id;
    if (!isValidUuid(targetId)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    const { role, is_active, full_name } = req.body || {};
    const updates = {};

    if (role !== undefined) {
      if (!["user", "admin"].includes(role)) {
        return res.status(400).json({ error: "Role must be either 'user' or 'admin'." });
      }
      if (targetId === req.user.id && role !== "admin") {
        return res.status(400).json({ error: "You cannot demote your own active admin account." });
      }
      updates.role = role;
    }
    if (is_active !== undefined) {
      if (targetId === req.user.id && !is_active) {
        return res.status(400).json({ error: "You cannot deactivate your own active admin account." });
      }
      updates.is_active = Boolean(is_active);
    }
    if (full_name !== undefined) {
      const cleanName = String(full_name).trim();
      if (cleanName.length < 2) {
        return res.status(400).json({ error: "Full name must be at least 2 characters." });
      }
      updates.full_name = cleanName;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No valid fields provided to update." });
    }

    const supabase = getSupabase();
    const { data: updated, error } = await supabase
      .from("users")
      .update(updates)
      .eq("id", targetId)
      .select("id, full_name, email, role, is_active, created_at, last_login_at")
      .single();

    if (error) {
      return res.status(500).json({ error: "Failed to update user: " + error.message });
    }
    return res.json({ user: updated });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete("/api/users/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetId = req.params.id;
    if (!isValidUuid(targetId)) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    if (targetId === req.user.id) {
      return res.status(400).json({ error: "You cannot delete your own active admin account." });
    }
    const supabase = getSupabase();
    const { error } = await supabase.from("users").delete().eq("id", targetId);
    if (error) {
      return res.status(500).json({ error: "Failed to delete user: " + error.message });
    }
    return res.json({ ok: true, deleted_id: targetId });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// ============================================================================
// DETECTIONS ENDPOINTS (Features 11, 12, 15, 19, 20)
// ============================================================================

app.post("/api/detections", requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const validModels = ["screwdriver", "shirt", "shorts", "all"];
    const validSources = ["upload", "batch", "camera", "sample"];

    const model_id = validModels.includes(body.model_id) ? body.model_id : null;
    if (!model_id) {
      return res.status(400).json({ error: "Invalid model_id." });
    }
    const source_type = validSources.includes(body.source_type) ? body.source_type : "upload";
    const image_name = String(body.image_name || "untitled.jpg").slice(0, 200);
    const model_title = String(body.model_title || model_id).slice(0, 120);
    const confidence_threshold = Number(body.confidence_threshold);
    const inference_time_ms = Number(body.inference_time_ms);
    const detections_json = Array.isArray(body.detections_json) ? body.detections_json : [];

    // Recompute class_counts & total_objects server-side for guaranteed consistency
    const class_counts = {};
    for (const d of detections_json) {
      const lbl = String(d.label || "unknown");
      class_counts[lbl] = (class_counts[lbl] || 0) + 1;
    }
    const total_objects = detections_json.length;
    const no_object_detected = total_objects === 0;

    // Guard thumbnail size (keep under 350 KB base64)
    let thumbnail_data = typeof body.thumbnail_data === "string" ? body.thumbnail_data : null;
    if (thumbnail_data && thumbnail_data.length > 450000) {
      thumbnail_data = null;
    }

    const supabase = getSupabase();
    const { data: created, error } = await supabase
      .from("detections")
      .insert({
        user_id: req.user.id,
        model_id,
        model_title,
        source_type,
        image_name,
        image_width: Number.isFinite(Number(body.image_width)) ? Math.round(Number(body.image_width)) : null,
        image_height: Number.isFinite(Number(body.image_height)) ? Math.round(Number(body.image_height)) : null,
        confidence_threshold: Number.isFinite(confidence_threshold) ? Number(confidence_threshold.toFixed(2)) : 0.5,
        inference_time_ms: Number.isFinite(inference_time_ms) ? Number(inference_time_ms.toFixed(2)) : 0,
        total_objects,
        class_counts,
        detections_json,
        no_object_detected,
        thumbnail_data,
      })
      .select("*")
      .single();

    if (error) {
      return res.status(500).json({ error: "Failed to save detection record: " + error.message });
    }
    return res.status(201).json({ detection: created });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(val) {
  return typeof val === "string" && UUID_RE.test(val);
}

app.get("/api/detections", requireAuth, async (req, res) => {
  try {
    const { search, model_id, class_name, source_type, date_from, date_to, start_iso, end_iso, scope } = req.query;
    const supabase = getSupabase();

    // Total unfiltered count accessible to this user (for Delete All button state)
    let countQuery = supabase.from("detections").select("id", { count: "exact", head: true });
    if (req.user.role !== "admin" || scope === "mine") {
      countQuery = countQuery.eq("user_id", req.user.id);
    }
    const { count: totalAccessible } = await countQuery;

    let query = supabase
      .from("detections")
      .select(
        "id, user_id, model_id, model_title, source_type, image_name, image_width, image_height, confidence_threshold, inference_time_ms, total_objects, class_counts, detections_json, no_object_detected, thumbnail_data, created_at"
      )
      .order("created_at", { ascending: false })
      .limit(300);

    if (req.user.role !== "admin" || scope === "mine") {
      query = query.eq("user_id", req.user.id);
    }
    if (model_id && model_id !== "all_filter") {
      query = query.eq("model_id", model_id);
    }
    if (source_type && source_type !== "all") {
      query = query.eq("source_type", source_type);
    }
    if (start_iso) {
      query = query.gte("created_at", String(start_iso));
    } else if (date_from) {
      query = query.gte("created_at", `${date_from}T00:00:00.000Z`);
    }
    if (end_iso) {
      query = query.lte("created_at", String(end_iso));
    } else if (date_to) {
      query = query.lte("created_at", `${date_to}T23:59:59.999Z`);
    }

    const { data: rows, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to load detection history: " + error.message });
    }

    let filtered = rows || [];

    // Filter by detected class name (case-insensitive)
    if (class_name && class_name !== "all") {
      const target = String(class_name).toLowerCase();
      if (target === "__none__") {
        filtered = filtered.filter((r) => r.no_object_detected || r.total_objects === 0);
      } else {
        filtered = filtered.filter((r) => {
          const counts = r.class_counts || {};
          return Object.keys(counts).some((k) => k.toLowerCase() === target && counts[k] > 0);
        });
      }
    }

    // Search across image_name, model_title, id, and detected classes
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      filtered = filtered.filter((r) => {
        const classesStr = Object.keys(r.class_counts || {}).join(" ").toLowerCase();
        return (
          (r.image_name || "").toLowerCase().includes(q) ||
          (r.model_title || "").toLowerCase().includes(q) ||
          (r.model_id || "").toLowerCase().includes(q) ||
          (r.id || "").toLowerCase().includes(q) ||
          classesStr.includes(q)
        );
      });
    }

    // Attach feedback counts per detection
    const { data: fbRows } = await supabase.from("feedback").select("detection_id");
    const fbCounts = {};
    for (const f of fbRows || []) {
      fbCounts[f.detection_id] = (fbCounts[f.detection_id] || 0) + 1;
    }

    const enriched = filtered.map((r) => ({
      ...r,
      feedback_count: fbCounts[r.id] || 0,
    }));

    return res.json({
      detections: enriched,
      total: enriched.length,
      total_accessible: totalAccessible ?? enriched.length,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete("/api/detections", requireAuth, async (req, res) => {
  try {
    const supabase = getSupabase();
    const scope = req.query.scope === "all" && req.user.role === "admin" ? "all" : "mine";

    let delQuery = supabase.from("detections").delete({ count: "exact" });
    if (scope === "mine") {
      delQuery = delQuery.eq("user_id", req.user.id);
    } else {
      // PostgREST requires a filter clause on DELETE
      delQuery = delQuery.not("id", "is", null);
    }

    const { count, error } = await delQuery;
    if (error) {
      return res.status(500).json({ error: "Failed to clear detection history: " + error.message });
    }
    return res.json({ ok: true, scope, deleted_count: count ?? 0 });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.get("/api/detections/:id", requireAuth, async (req, res) => {
  try {
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: "Invalid detection record ID." });
    }
    const supabase = getSupabase();
    const { data: detection, error } = await supabase
      .from("detections")
      .select("*")
      .eq("id", req.params.id)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ error: "Failed to load detection record." });
    }
    if (!detection) {
      return res.status(404).json({ error: "Detection record not found." });
    }
    if (req.user.role !== "admin" && detection.user_id !== req.user.id) {
      return res.status(403).json({ error: "You do not have permission to view this record." });
    }

    const { data: feedback } = await supabase
      .from("feedback")
      .select("id, issue_type, expected_label, notes, status, created_at")
      .eq("detection_id", detection.id)
      .order("created_at", { ascending: false });

    return res.json({ detection, feedback: feedback || [] });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete("/api/detections/:id", requireAuth, async (req, res) => {
  try {
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: "Invalid detection record ID." });
    }
    const supabase = getSupabase();
    const { data: existing } = await supabase
      .from("detections")
      .select("id, user_id")
      .eq("id", req.params.id)
      .maybeSingle();

    if (!existing) {
      return res.status(404).json({ error: "Detection record not found." });
    }
    if (req.user.role !== "admin" && existing.user_id !== req.user.id) {
      return res.status(403).json({ error: "Not authorized to delete this record." });
    }

    const { error } = await supabase.from("detections").delete().eq("id", req.params.id);
    if (error) {
      return res.status(500).json({ error: "Failed to delete detection record." });
    }
    return res.json({ ok: true, deleted_id: req.params.id });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// ============================================================================
// ANALYTICS ENDPOINT (Features 1 & 13: Dashboard & Detection Analytics)
// ============================================================================

app.get("/api/analytics", requireAuth, async (req, res) => {
  try {
    const { model_id, class_name, date_from, date_to, start_iso, end_iso, tz_offset, scope } = req.query;
    const tzMin = Number.isFinite(Number(tz_offset)) ? Number(tz_offset) : 0;
    const supabase = getSupabase();

    let detQuery = supabase
      .from("detections")
      .select("id, user_id, model_id, model_title, source_type, image_name, total_objects, class_counts, inference_time_ms, no_object_detected, created_at")
      .order("created_at", { ascending: false });

    if (req.user.role !== "admin" || scope === "mine") {
      detQuery = detQuery.eq("user_id", req.user.id);
    }
    if (model_id && model_id !== "all_filter") {
      detQuery = detQuery.eq("model_id", model_id);
    }
    if (start_iso) {
      detQuery = detQuery.gte("created_at", String(start_iso));
    } else if (date_from) {
      detQuery = detQuery.gte("created_at", `${date_from}T00:00:00.000Z`);
    }
    if (end_iso) {
      detQuery = detQuery.lte("created_at", String(end_iso));
    } else if (date_to) {
      detQuery = detQuery.lte("created_at", `${date_to}T23:59:59.999Z`);
    }

    const { data: rows, error } = await detQuery;
    if (error) {
      return res.status(500).json({ error: "Failed to compute analytics: " + error.message });
    }

    let fbQuery = supabase.from("feedback").select("id, status, issue_type, user_id");
    if (req.user.role !== "admin" || scope === "mine") {
      fbQuery = fbQuery.eq("user_id", req.user.id);
    }
    const { data: fbRows } = await fbQuery;

    let list = rows || [];
    if (class_name && class_name !== "all") {
      const target = String(class_name).toLowerCase();
      if (target === "__none__") {
        list = list.filter((r) => r.no_object_detected || Number(r.total_objects || 0) === 0);
      } else {
        list = list.filter((r) => {
          const counts = r.class_counts || {};
          return Object.keys(counts).some((k) => k.toLowerCase() === target && Number(counts[k]) > 0);
        });
      }
    }
    const totalRuns = list.length;
    let totalObjects = 0;
    let totalMs = 0;
    let zeroDetectionRuns = 0;
    const byModel = { screwdriver: 0, shirt: 0, shorts: 0, all: 0 };
    const byClass = { screwdriver: 0, shirt: 0, Shorts: 0 };
    const bySource = { upload: 0, batch: 0, camera: 0, sample: 0 };
    const byDate = {};

    for (const r of list) {
      totalObjects += Number(r.total_objects || 0);
      totalMs += Number(r.inference_time_ms || 0);
      if (r.no_object_detected || Number(r.total_objects || 0) === 0) {
        zeroDetectionRuns += 1;
      }
      if (byModel[r.model_id] !== undefined) byModel[r.model_id] += 1;
      if (bySource[r.source_type] !== undefined) bySource[r.source_type] += 1;

      const counts = r.class_counts || {};
      for (const [k, v] of Object.entries(counts)) {
        byClass[k] = (byClass[k] || 0) + Number(v || 0);
      }

      let day = "";
      if (r.created_at) {
        const localMs = new Date(r.created_at).getTime() - tzMin * 60000;
        if (Number.isFinite(localMs)) day = new Date(localMs).toISOString().slice(0, 10);
      }
      if (day) {
        if (!byDate[day]) byDate[day] = { date: day, runs: 0, objects: 0 };
        byDate[day].runs += 1;
        byDate[day].objects += Number(r.total_objects || 0);
      }
    }

    const timeline = Object.values(byDate).sort((a, b) => a.date.localeCompare(b.date));
    const avgInferenceMs = totalRuns > 0 ? Number((totalMs / totalRuns).toFixed(2)) : 0;

    return res.json({
      summary: {
        total_runs: totalRuns,
        total_objects: totalObjects,
        avg_inference_ms: avgInferenceMs,
        zero_detection_runs: zeroDetectionRuns,
        feedback_count: (fbRows || []).length,
      },
      by_model: byModel,
      by_class: byClass,
      by_source: bySource,
      timeline,
      recent: list.slice(0, 6),
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// ============================================================================
// FEEDBACK ENDPOINTS (Feature 18: Incorrect Detection Feedback)
// ============================================================================

app.post("/api/feedback", requireAuth, async (req, res) => {
  try {
    const { detection_id, issue_type, expected_label, notes } = req.body || {};
    const validTypes = ["incorrect_label", "false_positive", "missed_object", "inaccurate_box", "other"];

    if (!isValidUuid(detection_id)) {
      return res.status(400).json({ error: "A valid detection_id is required." });
    }
    if (!validTypes.includes(issue_type)) {
      return res.status(400).json({ error: "Please choose a valid feedback issue type." });
    }
    const cleanNotes = String(notes || "").trim();
    if (cleanNotes.length < 3) {
      return res.status(400).json({ error: "Please provide a brief description of the issue." });
    }

    const supabase = getSupabase();
    const { data: det } = await supabase
      .from("detections")
      .select("id, user_id")
      .eq("id", detection_id)
      .maybeSingle();

    if (!det) {
      return res.status(404).json({ error: "Referenced detection record does not exist." });
    }
    if (req.user.role !== "admin" && det.user_id !== req.user.id) {
      return res.status(403).json({ error: "Cannot attach feedback to another user's record." });
    }

    const { data: created, error } = await supabase
      .from("feedback")
      .insert({
        detection_id,
        user_id: req.user.id,
        issue_type,
        expected_label: expected_label ? String(expected_label).trim().slice(0, 80) : null,
        notes: cleanNotes.slice(0, 1000),
        status: "open",
      })
      .select("*")
      .single();

    if (error) {
      return res.status(500).json({ error: "Failed to save feedback: " + error.message });
    }
    return res.status(201).json({ feedback: created });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.get("/api/feedback", requireAuth, async (req, res) => {
  try {
    const supabase = getSupabase();
    let query = supabase
      .from("feedback")
      .select("id, detection_id, user_id, issue_type, expected_label, notes, status, created_at")
      .order("created_at", { ascending: false })
      .limit(200);

    if (req.user.role !== "admin") {
      query = query.eq("user_id", req.user.id);
    }

    const { data: fbRows, error } = await query;
    if (error) {
      return res.status(500).json({ error: "Failed to fetch feedback: " + error.message });
    }

    // Hydrate with detection summary & reporter email
    const detIds = [...new Set((fbRows || []).map((f) => f.detection_id))];
    let detMap = {};
    if (detIds.length > 0) {
      const { data: dets } = await supabase
        .from("detections")
        .select("id, model_id, model_title, image_name, total_objects, created_at")
        .in("id", detIds);
      for (const d of dets || []) detMap[d.id] = d;
    }

    const enriched = (fbRows || []).map((f) => ({
      ...f,
      detection: detMap[f.detection_id] || null,
    }));

    return res.json({ feedback: enriched });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

app.patch("/api/feedback/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: "Invalid feedback ID." });
    }
    const { status } = req.body || {};
    if (!["open", "reviewed", "resolved"].includes(status)) {
      return res.status(400).json({ error: "Status must be open, reviewed, or resolved." });
    }
    const supabase = getSupabase();
    const { data: updated, error } = await supabase
      .from("feedback")
      .update({ status })
      .eq("id", req.params.id)
      .select("*")
      .single();

    if (error) {
      return res.status(500).json({ error: "Failed to update feedback status." });
    }
    return res.json({ feedback: updated });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// Fallback for unknown /api routes
app.use("/api", (req, res) => {
  res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
});

module.exports = app;
