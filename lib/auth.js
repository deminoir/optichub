"use strict";

const jwt = require("jsonwebtoken");
const { getSupabase } = require("./db");

function getJwtSecret() {
  return process.env.JWT_SECRET || "optichub-local-dev-secret-change-in-production";
}

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      full_name: user.full_name,
    },
    getJwtSecret(),
    { expiresIn: "12h" }
  );
}

function extractToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  return null;
}

async function requireAuth(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: "Authentication required. Please sign in." });
    }
    let payload;
    try {
      payload = jwt.verify(token, getJwtSecret());
    } catch {
      return res.status(401).json({ error: "Session expired or invalid token. Please sign in again." });
    }

    const supabase = getSupabase();
    const { data: user, error } = await supabase
      .from("users")
      .select("id, full_name, email, role, is_active, created_at, last_login_at")
      .eq("id", payload.sub)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ error: "Failed to verify user session." });
    }
    if (!user) {
      return res.status(401).json({ error: "Account no longer exists. Please sign in again." });
    }
    if (!user.is_active) {
      return res.status(403).json({ error: "Your account has been deactivated by an administrator." });
    }

    req.user = user;
    next();
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message || "Authentication error." });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({
      error: "Access denied. Administrator privileges are required for this action.",
    });
  }
  next();
}

module.exports = { signToken, requireAuth, requireAdmin };
