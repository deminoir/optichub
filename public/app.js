"use strict";

const OpticApp = (() => {
  const TOKEN_KEY = "optichub_jwt_token";
  const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
  const MAX_FILE_BYTES = 15 * 1024 * 1024;
  const EYE_OPEN_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const EYE_OFF_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a21.8 21.8 0 0 1 5.06-5.94"/><path d="M9.9 4.24A10.94 10.94 0 0 1 12 5c6.5 0 10 7 10 7a21.8 21.8 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;

  const state = {
    token: sessionStorage.getItem(TOKEN_KEY) || null,
    user: null,
    models: [],
    currentView: "dashboard",
    studioMode: "single",
    confidence: 0.5,
    single: {
      img: null,
      fileName: "",
      sourceType: "upload",
      rawCandidates: null,
      lastResult: null,
      savedId: null,
      modelId: null,
      modelTitle: "",
    },
    batch: {
      files: [],
      results: [],
    },
    camera: {
      stream: null,
      running: false,
      rafId: null,
      targetBoxes: [],
      displayBoxes: [],
      lastMs: 0,
      lastWidth: 0,
      lastHeight: 0,
      frameCount: 0,
      fpsTimer: 0,
    },
    historyRows: [],
    historyTotalAccessible: 0,
    confirmCallback: null,
    charts: {},
  };

  // ==================== HELPERS ====================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDateTime(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }

  function formatClassCounts(countsObj) {
    const entries = Object.entries(countsObj || {}).filter(([, v]) => Number(v) > 0);
    if (!entries.length) return `<span class="badge badge-amber">No objects (0)</span>`;
    return entries
      .map(([k, v]) => {
        const cls =
          k.toLowerCase() === "screwdriver"
            ? "badge-cyan"
            : k.toLowerCase() === "shirt"
            ? "badge-emerald"
            : "badge-amber";
        return `<span class="badge ${cls}">${escapeHtml(k)}: ${v}</span>`;
      })
      .join(" ");
  }

  function toast(message, type = "info") {
    const stack = $("toast-stack");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function showAlert(id, message, variant = "error") {
    const el = $(id);
    if (!el) return;
    if (!message) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.className = `alert alert-${variant}`;
    el.textContent = message;
    el.classList.remove("hidden");
  }

  async function api(url, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const res = await fetch(url, { ...options, headers });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      if (url !== "/api/auth/login" && url !== "/api/auth/register") {
        if (res.status === 401) {
          handleLogout(true);
        } else if (res.status === 403 && /deactivated/i.test(data.error || "")) {
          handleLogout(true, "Your account has been deactivated.");
        }
      }
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
  }

  // ==================== AUTHENTICATION (Feature 2) ====================
  function showAuthScreen(message = "") {
    stopCamera();
    $("app-shell").classList.add("hidden");
    $("auth-screen").classList.remove("hidden");
    if (message) showAlert("auth-alert", message, "info");
  }

  function showAppShell() {
    $("auth-screen").classList.add("hidden");
    $("app-shell").classList.remove("hidden");
    $("sidebar-user-name").textContent = state.user.full_name;
    $("sidebar-user-email").textContent = state.user.email;
    const isAdmin = state.user.role === "admin";
    const roleEl = $("sidebar-user-role");
    roleEl.textContent = isAdmin ? "ADMIN" : "USER";
    roleEl.className = isAdmin ? "badge badge-emerald" : "badge badge-cyan";

    // Role-aware sidebar & dashboard layout
    $("nav-admin-section").textContent = isAdmin ? "Administration" : "Account";
    $("nav-admin-btn").textContent = isAdmin ? "Users & Feedback" : "My Feedback";
    $("dash-runs-label").textContent = isAdmin ? "Total Runs" : "My Runs";
    $("dash-feedback-card").classList.toggle("hidden", !isAdmin);
    $("dash-kpi-grid").className = isAdmin ? "grid grid-4" : "grid grid-3";
  }

  function resetPasswordFields() {
    ["login-password", "reg-password"].forEach((id) => {
      const inp = $(id);
      if (inp) {
        inp.value = "";
        inp.type = "password";
      }
    });
    document.querySelectorAll(".password-toggle").forEach((btn) => {
      btn.innerHTML = EYE_OPEN_SVG;
      btn.setAttribute("aria-label", "Show password");
    });
  }

  function clearWorkspaceState() {
    // Clear single-image detection preview & state
    state.single = {
      img: null,
      fileName: "",
      sourceType: "upload",
      rawCandidates: null,
      lastResult: null,
      savedId: null,
      modelId: null,
      modelTitle: "",
    };
    if ($("single-orig-img")) {
      $("single-orig-img").src = "";
      $("single-orig-img").classList.add("hidden");
    }
    if ($("single-orig-placeholder")) $("single-orig-placeholder").classList.remove("hidden");
    if ($("single-orig-meta")) $("single-orig-meta").textContent = "—";
    const outCanvas = $("single-output-canvas");
    if (outCanvas) {
      if (outCanvas.width && outCanvas.height) {
        outCanvas.getContext("2d").clearRect(0, 0, outCanvas.width, outCanvas.height);
      }
      outCanvas.classList.add("hidden");
    }
    if ($("single-out-placeholder")) $("single-out-placeholder").classList.remove("hidden");
    if ($("single-no-object")) $("single-no-object").classList.add("hidden");
    if ($("btn-run-single")) $("btn-run-single").disabled = true;
    if ($("btn-download-single")) $("btn-download-single").disabled = true;
    if ($("btn-feedback-single")) $("btn-feedback-single").disabled = true;
    if ($("btn-resave-single")) $("btn-resave-single").classList.add("hidden");
    if ($("single-saved-badge")) {
      $("single-saved-badge").textContent = "Unsaved";
      $("single-saved-badge").className = "badge badge-slate";
    }
    if ($("single-timing-badge")) $("single-timing-badge").textContent = "— ms";
    if ($("single-counts")) $("single-counts").innerHTML = `<span class="badge badge-slate">Total: 0</span>`;
    if ($("single-boxes-body")) $("single-boxes-body").innerHTML = `<tr><td colspan="5" class="muted">No detections yet.</td></tr>`;

    // Clear batch state
    state.batch = { files: [], results: [] };
    if ($("batch-results-grid")) $("batch-results-grid").innerHTML = "";
    if ($("batch-summary")) $("batch-summary").textContent = "No files selected.";
    if ($("btn-run-batch")) $("btn-run-batch").disabled = true;

    // Clear user-specific tables, modals & charts so next account starts spotless
    state.historyRows = [];
    state.historyTotalAccessible = 0;
    if ($("history-tbody")) $("history-tbody").innerHTML = "";
    if ($("dash-recent-body")) $("dash-recent-body").innerHTML = `<tr><td colspan="6" class="muted">No detections yet.</td></tr>`;
    if ($("admin-users-tbody")) $("admin-users-tbody").innerHTML = "";
    if ($("feedback-tbody")) $("feedback-tbody").innerHTML = `<tr><td colspan="6" class="muted">No feedback yet.</td></tr>`;
    if ($("detail-content")) $("detail-content").innerHTML = "";
    if ($("sidebar-user-name")) $("sidebar-user-name").textContent = "—";
    if ($("sidebar-user-email")) $("sidebar-user-email").textContent = "—";
    Object.keys(state.charts).forEach((k) => {
      try { state.charts[k].destroy(); } catch { /* ignore */ }
      delete state.charts[k];
    });
    ["modal-confirm", "modal-feedback", "modal-detail", "modal-lightbox"].forEach((id) => {
      if ($(id)) closeModal(id);
    });
    showAlert("studio-error", "");
    showAlert("studio-status", "");
    showAlert("admin-access-banner", "");
  }

  function handleLogout(silent = false, customMessage = "") {
    stopCamera();
    if (!silent && state.token) {
      fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    }
    state.token = null;
    state.user = null;
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    resetPasswordFields();
    if ($("login-email")) $("login-email").value = "";
    if ($("reg-name")) $("reg-name").value = "";
    if ($("reg-email")) $("reg-email").value = "";
    clearWorkspaceState();
    try {
      if (location.hash !== "#login") history.replaceState({ view: "login" }, "", "#login");
    } catch { /* ignore */ }
    const msg = customMessage || (silent ? "Session ended. Please sign in again." : "Signed out.");
    showAuthScreen(msg);
  }

  function getHashView() {
    const raw = (location.hash || "").replace(/^#/, "").trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(VIEW_TITLES, raw) ? raw : null;
  }

  async function initAuth() {
    // Remove any legacy localStorage token from earlier versions so closing the tab ends sessions
    localStorage.removeItem(TOKEN_KEY);
    state.token = sessionStorage.getItem(TOKEN_KEY) || null;

    // Check health & DB config
    try {
      const health = await fetch("/api/health").then((r) => r.json());
      if (!health.databaseConfigured) {
        showAlert(
          "auth-db-warning",
          "Database is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
          "warning"
        );
      } else if ($("reg-first-admin-note")) {
        $("reg-first-admin-note").classList.toggle("hidden", Boolean(health.hasUsers));
      }
    } catch {
      /* ignore */
    }

    await loadModels();

    const requestedView = getHashView();
    if (!state.token) {
      try {
        history.replaceState({ view: "login" }, "", "#login");
      } catch { /* ignore */ }
      showAuthScreen(requestedView ? "Please sign in to access that page." : "");
      return;
    }
    try {
      const { user } = await api("/api/auth/me");
      state.user = user;
      showAppShell();
      navigate(requestedView || "dashboard", false);
      try {
        history.replaceState({ view: requestedView || "dashboard" }, "", `#${requestedView || "dashboard"}`);
      } catch { /* ignore */ }
    } catch {
      handleLogout(true);
    }
  }

  // ==================== MODELS REGISTRY (Features 4, 14, 23) ====================
  async function loadModels() {
    try {
      const data = await fetch("/api/models").then((r) => r.json());
      state.models = data.models || [];
      $("topbar-status").textContent = `${state.models.length} Models Ready`;
      populateModelSelector();
    } catch {
      toast("Failed to load model registry from /api/models.", "error");
    }
  }

  function populateModelSelector() {
    const sel = $("model-select");
    if (!sel) return;
    sel.innerHTML = "";
    for (const m of state.models) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.code}: ${m.title} (${m.labels.join(", ")})`;
      sel.appendChild(opt);
    }
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "All Models (M1 + M2 + M3)";
    sel.appendChild(allOpt);
    updateActiveClassesBadge();
  }

  function getSelectedModels() {
    const val = $("model-select").value;
    if (val === "all") return state.models;
    const found = state.models.find((m) => m.id === val);
    return found ? [found] : state.models.slice(0, 1);
  }

  function getSelectedModelMeta() {
    const val = $("model-select").value;
    if (val === "all") {
      return { id: "all", title: "All 3 Models (M1+M2+M3)" };
    }
    const found = state.models.find((m) => m.id === val);
    return found ? { id: found.id, title: `${found.code}: ${found.title}` } : { id: val, title: val };
  }

  function updateActiveClassesBadge() {
    const selected = getSelectedModels();
    const labels = selected.flatMap((m) => m.labels);
    $("active-classes-badge").textContent = `${labels.length === 1 ? "Target" : "Targets"}: ${labels.join(", ") || "—"}`;
  }

  // ==================== NAVIGATION ====================
  const VIEW_TITLES = {
    dashboard: "Dashboard",
    studio: "Detection Studio",
    history: "History & Reports",
    analytics: "Detection Analytics",
    performance: "Model Performance Dashboard",
    models: "Model Information",
    admin: "User Management & Feedback",
  };

  function navigate(view, pushHash = true) {
    if (!state.user || !sessionStorage.getItem(TOKEN_KEY)) {
      try {
        if (location.hash !== "#login") history.replaceState({ view: "login" }, "", "#login");
      } catch { /* ignore */ }
      showAuthScreen("Please sign in to access that page.");
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(VIEW_TITLES, view)) {
      view = "dashboard";
    }
    if (view !== "studio") stopCamera();
    state.currentView = view;
    if (pushHash) {
      try {
        if (location.hash !== `#${view}`) history.pushState({ view }, "", `#${view}`);
      } catch { /* ignore */ }
    }
    const isAdmin = state.user.role === "admin";
    $("topbar-title").textContent =
      view === "admin" ? (isAdmin ? "Users & Feedback" : "My Feedback") : VIEW_TITLES[view] || "OpticHub";
    $("quick-detect-btn").classList.toggle("hidden", view === "studio");

    document.querySelectorAll(".view-section").forEach((s) => s.classList.add("hidden"));
    const target = $(`view-${view}`);
    if (target) target.classList.remove("hidden");

    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === view);
    });

    // Close mobile sidebar drawer
    $("sidebar").classList.remove("open");
    $("sidebar-overlay").classList.remove("open");

    if (view === "dashboard") loadDashboard();
    if (view === "history") loadHistory();
    if (view === "analytics") loadAnalytics();
    if (view === "performance") renderPerformanceView();
    if (view === "models") renderModelInfoView();
    if (view === "admin") loadAdminAndFeedback();
  }

  // ==================== VIEW 1: DASHBOARD (Feature 1) ====================
  async function loadDashboard() {
    renderDashboardModels();
    try {
      const data = await api("/api/analytics");
      const s = data.summary || {};
      $("dash-total-runs").textContent = s.total_runs ?? 0;
      $("dash-total-objects").textContent = s.total_objects ?? 0;
      $("dash-avg-ms").textContent = `${s.avg_inference_ms ?? 0} ms`;
      $("dash-feedback-count").textContent = s.feedback_count ?? 0;

      const tbody = $("dash-recent-body");
      const recent = data.recent || [];
      if (!recent.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="muted">No detections yet.</td></tr>`;
      } else {
        tbody.innerHTML = recent
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(formatDateTime(r.created_at))}</td>
            <td><strong>${escapeHtml(r.model_title)}</strong></td>
            <td>${escapeHtml(r.image_name)} <span class="badge badge-slate">${escapeHtml(r.source_type)}</span></td>
            <td>${formatClassCounts(r.class_counts)}</td>
            <td>${r.inference_time_ms} ms</td>
            <td><button class="btn btn-secondary btn-sm" onclick="OpticApp.openDetectionDetail('${r.id}')" type="button">Inspect</button></td>
          </tr>`
          )
          .join("");
      }
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderDashboardModels() {
    const grid = $("dash-models-grid");
    grid.innerHTML = state.models
      .map((m) => {
        const map50 = ((m.metrics?.map50 || 0) * 100).toFixed(1);
        return `
        <div class="card model-card">
          <div class="flex-row" style="justify-content:space-between; margin-bottom:10px;">
            <span class="badge badge-cyan">${escapeHtml(m.code)}</span>
            <span class="badge badge-emerald">mAP@50: ${map50}%</span>
          </div>
          <h4 style="margin:0 0 6px;">${escapeHtml(m.title)}</h4>
          <p class="muted" style="margin:0 0 14px; font-size:0.84rem;">${escapeHtml(m.description)}</p>
          <div class="mt-auto">
            <div style="font-size:0.8rem; color:var(--text-muted); margin-bottom:12px;">
              Class: <strong>${escapeHtml(m.labels[0])}</strong>
            </div>
            <button class="btn btn-primary btn-sm btn-block" onclick="OpticApp.launchModel('${m.id}')" type="button">
              Open ${escapeHtml(m.code)}
            </button>
          </div>
        </div>`;
      })
      .join("");
  }

  function launchModel(modelId) {
    navigate("studio");
    $("model-select").value = modelId;
    updateActiveClassesBadge();
  }

  // ==================== VIEW 2: DETECTION STUDIO ====================
  function validateImageFile(file) {
    if (!file) return "No file selected.";
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    const validExt = ["jpg", "jpeg", "png", "webp"].includes(ext);
    if (!ALLOWED_TYPES.includes(file.type) && !validExt) {
      return `Unsupported file "${file.name}" (${file.type || "." + ext}). Please upload a valid JPG, PNG, or WebP image.`;
    }
    if (file.size > MAX_FILE_BYTES) {
      return `File "${file.name}" is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Maximum allowed size is 15 MB.`;
    }
    return null;
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Could not decode "${file.name}". The image file may be corrupted.`));
      };
      img.src = url;
    });
  }

  function loadImageFromUrl(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Failed to load sample image from ${url}`));
      img.src = url;
    });
  }

  function setSingleInputImage(img, fileName, sourceType = "upload") {
    showAlert("studio-error", "");
    state.single.img = img;
    state.single.fileName = fileName;
    state.single.sourceType = sourceType;
    state.single.rawCandidates = null;
    state.single.lastResult = null;
    state.single.savedId = null;

    const origEl = $("single-orig-img");
    origEl.src = img.src;
    origEl.classList.remove("hidden");
    $("single-orig-placeholder").classList.add("hidden");
    $("single-orig-meta").textContent = `${fileName} (${img.naturalWidth}×${img.naturalHeight})`;

    $("single-output-canvas").classList.add("hidden");
    $("single-out-placeholder").classList.remove("hidden");
    $("single-no-object").classList.add("hidden");
    $("btn-run-single").disabled = false;
    $("btn-download-single").disabled = true;
    $("btn-feedback-single").disabled = true;
    $("btn-resave-single").classList.add("hidden");
    $("single-saved-badge").textContent = "Ready to run";
    $("single-saved-badge").className = "badge badge-slate";
  }

  async function handleSingleFileSelected(file) {
    const err = validateImageFile(file);
    if (err) {
      showAlert("studio-error", err, "error");
      toast(err, "error");
      return;
    }
    try {
      const img = await loadImageFromFile(file);
      // Preserve data URL for preview since blob URL was revoked
      const reader = new FileReader();
      reader.onload = () => {
        const previewImg = new Image();
        previewImg.onload = () => setSingleInputImage(previewImg, file.name, "upload");
        previewImg.src = reader.result;
      };
      reader.readAsDataURL(file);
    } catch (e) {
      showAlert("studio-error", e.message, "error");
    }
  }

  async function runSingleDetection() {
    if (!state.single.img) {
      showAlert("studio-error", "Please upload an image or pick a sample first.", "error");
      return;
    }
    showAlert("studio-error", "");
    const models = getSelectedModels();
    const meta = getSelectedModelMeta();
    $("btn-run-single").disabled = true;
    showAlert("studio-status", `Running ${meta.title}...`, "info");

    const inputImg = state.single.img;
    try {
      const res = await OpticDetector.runModels(
        inputImg,
        models,
        state.confidence,
        (msg) => showAlert("studio-status", msg, "info"),
        { crossModelNms: models.length > 1, crossIouThreshold: 0.42 }
      );
      if (state.single.img !== inputImg) return;
      showAlert("studio-status", "");
      state.single.rawCandidates = res.rawCandidates;
      state.single.lastResult = res;
      state.single.modelId = meta.id;
      state.single.modelTitle = meta.title;

      renderSingleOutput(res.boxes, res.inferenceTimeMs);

      // Persist automatically to Supabase (Features 11 & 20)
      await saveSingleResultToDb(res.boxes, res.inferenceTimeMs, res.width, res.height);
    } catch (err) {
      showAlert("studio-status", "");
      showAlert("studio-error", `Detection error: ${err.message}`, "error");
      toast(err.message, "error");
    } finally {
      $("btn-run-single").disabled = false;
    }
  }

  function renderSingleOutput(boxes, inferenceMs) {
    const canvas = $("single-output-canvas");
    OpticDetector.drawDetections(canvas, state.single.img, boxes, true);
    canvas.classList.remove("hidden");
    $("single-out-placeholder").classList.add("hidden");
    $("btn-download-single").disabled = false;

    $("single-timing-badge").textContent = `${inferenceMs} ms`;
    const counts = OpticDetector.countByClass(boxes);

    // Feature 19: Explicit No Object Detected Notification
    if (boxes.length === 0) {
      $("no-obj-thresh").textContent = `${Math.round(state.confidence * 100)}%`;
      $("single-no-object").classList.remove("hidden");
    } else {
      $("single-no-object").classList.add("hidden");
    }

    // Feature 10: Object Counting
    $("single-counts").innerHTML = `
      <span class="badge ${boxes.length ? "badge-emerald" : "badge-amber"}">Total: ${boxes.length}</span>
      ${formatClassCounts(counts)}
    `;

    // Box table
    const tbody = $("single-boxes-body");
    if (!boxes.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="muted">0 objects detected above ${Math.round(state.confidence * 100)}% confidence threshold.</td></tr>`;
    } else {
      tbody.innerHTML = boxes
        .map(
          (b, idx) => `
        <tr>
          <td>${idx + 1}</td>
          <td><span class="badge badge-cyan">${escapeHtml(b.label)}</span></td>
          <td><strong>${(b.score * 100).toFixed(1)}%</strong></td>
          <td>${escapeHtml(b.model_title)}</td>
          <td><code>[${b.left}, ${b.top}, ${b.right}, ${b.bottom}]</code></td>
        </tr>`
        )
        .join("");
    }
  }

  async function saveSingleResultToDb(boxes, inferenceMs, width, height) {
    try {
      const canvas = $("single-output-canvas");
      const thumbnail = OpticDetector.createThumbnail(canvas, 320);
      const { detection } = await api("/api/detections", {
        method: "POST",
        body: JSON.stringify({
          model_id: state.single.modelId,
          model_title: state.single.modelTitle,
          source_type: state.single.sourceType,
          image_name: state.single.fileName,
          image_width: width,
          image_height: height,
          confidence_threshold: state.confidence,
          inference_time_ms: inferenceMs,
          detections_json: boxes,
          thumbnail_data: thumbnail,
        }),
      });
      state.single.savedId = detection.id;
      $("single-saved-badge").textContent = `Saved · ID ${detection.id.slice(0, 8)}`;
      $("single-saved-badge").className = "badge badge-emerald";
      $("btn-feedback-single").disabled = false;
      $("btn-resave-single").classList.add("hidden");
      toast("Detection saved to database history.", "success");
    } catch (err) {
      $("single-saved-badge").textContent = "Save failed";
      $("single-saved-badge").className = "badge badge-rose";
      toast("Detection succeeded locally, but DB save failed: " + err.message, "error");
    }
  }

  // Feature 9: Live threshold adjustment on last run
  function handleThresholdChange(newVal) {
    state.confidence = Number(newVal) / 100;
    $("conf-value").textContent = `${newVal}%`;
    if (state.studioMode === "single" && state.single.rawCandidates && state.single.img) {
      const filtered = OpticDetector.applyThresholdAndNms(
        state.single.rawCandidates,
        state.confidence,
        0.45,
        state.single.modelId === "all",
        0.42
      );
      renderSingleOutput(filtered, state.single.lastResult.inferenceTimeMs);
      $("btn-resave-single").classList.remove("hidden");
    }
  }

  // Feature 16: Download annotated PNG
  function downloadSingleAnnotated() {
    const canvas = $("single-output-canvas");
    if (canvas.classList.contains("hidden")) return;
    const link = document.createElement("a");
    const base = (state.single.fileName || "detection").replace(/\.[^.]+$/, "");
    link.download = `optichub_${state.single.modelId}_${base}_annotated.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
    toast("Annotated PNG downloaded.", "success");
  }

  // Built-in samples (including a generated blank canvas image for No Object Detected test!)
  async function loadSample(kind) {
    showAlert("studio-error", "");
    if (kind === "blank") {
      const c = document.createElement("canvas");
      c.width = 480;
      c.height = 320;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#e2e8f0";
      ctx.fillRect(0, 0, 480, 320);
      ctx.fillStyle = "#64748b";
      ctx.font = "600 18px sans-serif";
      ctx.fillText("No target objects", 160, 165);
      const img = new Image();
      img.onload = () => setSingleInputImage(img, "blank_background_no_object.png", "sample");
      img.src = c.toDataURL("image/png");
      return;
    }
    const sampleUrl = `/samples/${kind}_sample.jpg`;
    $("btn-run-single").disabled = true;
    showAlert("studio-status", `Loading ${kind} sample...`, "info");
    try {
      const img = await loadImageFromUrl(sampleUrl);
      showAlert("studio-status", "");
      $("model-select").value = kind;
      updateActiveClassesBadge();
      setSingleInputImage(img, `${kind}_sample.jpg`, "sample");
    } catch (err) {
      showAlert("studio-status", "");
      if (state.single.img) $("btn-run-single").disabled = false;
      showAlert("studio-error", err.message, "error");
    }
  }

  // ==================== MODE B: BATCH DETECTION (Feature 7) ====================
  function handleBatchFilesSelected(fileList) {
    showAlert("studio-error", "");
    const files = Array.from(fileList || []);
    const valid = [];
    const rejected = [];
    for (const f of files) {
      const err = validateImageFile(f);
      if (err) rejected.push(err);
      else valid.push(f);
    }
    if (rejected.length) {
      showAlert("studio-error", rejected.join(" "), "error");
    }
    state.batch.files = valid;
    $("batch-summary").textContent = valid.length
      ? `${valid.length} valid image(s) queued for batch detection.`
      : "No valid batch files selected.";
    $("btn-run-batch").disabled = valid.length === 0;
  }

  async function runBatchDetection() {
    if (!state.batch.files.length) return;
    showAlert("studio-error", "");
    const models = getSelectedModels();
    const meta = getSelectedModelMeta();
    const grid = $("batch-results-grid");
    grid.innerHTML = "";
    state.batch.results = [];
    $("btn-run-batch").disabled = true;

    for (let i = 0; i < state.batch.files.length; i++) {
      const file = state.batch.files[i];
      showAlert(
        "studio-status",
        `Batch processing ${i + 1} / ${state.batch.files.length}: ${file.name}...`,
        "info"
      );
      try {
        const img = await loadImageFromFile(file);
        const res = await OpticDetector.runModels(img, models, state.confidence, null, {
          crossModelNms: models.length > 1,
          crossIouThreshold: 0.42,
        });
        const c = document.createElement("canvas");
        OpticDetector.drawDetections(c, img, res.boxes, true);
        const fullDataUrl = c.toDataURL("image/png");
        const thumb = OpticDetector.createThumbnail(c, 300);

        let savedId = null;
        try {
          const saved = await api("/api/detections", {
            method: "POST",
            body: JSON.stringify({
              model_id: meta.id,
              model_title: meta.title,
              source_type: "batch",
              image_name: file.name,
              image_width: res.width,
              image_height: res.height,
              confidence_threshold: state.confidence,
              inference_time_ms: res.inferenceTimeMs,
              detections_json: res.boxes,
              thumbnail_data: thumb,
            }),
          });
          savedId = saved.detection.id;
        } catch {
          /* keep card rendered even if DB fails */
        }

        const item = { fileName: file.name, fullDataUrl, res, savedId, modelId: meta.id };
        state.batch.results.push(item);

        const card = document.createElement("div");
        card.className = "batch-card";
        card.innerHTML = `
          <div class="flex-row" style="justify-content:space-between;">
            <strong style="font-size:0.86rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:190px;" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</strong>
            <span class="badge badge-cyan">${res.inferenceTimeMs} ms</span>
          </div>
          <img src="${fullDataUrl}" alt="${escapeHtml(file.name)}" />
          <div class="count-chips">
            ${
              res.boxes.length === 0
                ? `<span class="badge badge-amber">No objects detected (0)</span>`
                : `<span class="badge badge-emerald">Total: ${res.boxes.length}</span> ${formatClassCounts(res.classCounts)}`
            }
          </div>
          <div class="flex-row" style="justify-content:space-between; margin-top:auto;">
            <a class="btn btn-secondary btn-sm" href="${fullDataUrl}" download="optichub_batch_${escapeHtml(file.name)}.png">Download PNG</a>
            ${
              savedId
                ? `<button class="btn btn-secondary btn-sm" onclick="OpticApp.openFeedbackModal('${savedId}')" type="button">Feedback</button>`
                : `<span class="muted" style="font-size:0.75rem;">Unsaved</span>`
            }
          </div>
        `;
        grid.appendChild(card);
      } catch (err) {
        const card = document.createElement("div");
        card.className = "batch-card";
        card.innerHTML = `<div class="alert alert-error" style="margin:0;">Failed to process ${escapeHtml(file.name)}: ${escapeHtml(err.message)}</div>`;
        grid.appendChild(card);
      }
    }

    showAlert("studio-status", "");
    $("btn-run-batch").disabled = false;
    toast(`Batch complete: processed ${state.batch.files.length} image(s).`, "success");
  }

  // ==================== MODE C: REAL-TIME CAMERA (Feature 6 & 22) ====================
  async function startCamera() {
    showAlert("cam-error", "");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showAlert(
        "cam-error",
        "Camera unavailable in this browser. Open OpticHub over HTTPS or localhost in Chrome or Edge.",
        "error"
      );
      return;
    }

    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
      } catch {
        // Fallback to any available webcam
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      state.camera.stream = stream;
      const video = $("cam-video");
      video.srcObject = stream;
      await video.play();

      $("cam-stage").classList.remove("hidden");
      $("cam-placeholder").classList.add("hidden");
      $("btn-cam-start").disabled = true;
      $("btn-cam-stop").disabled = false;
      $("btn-cam-snapshot").disabled = false;

      state.camera.running = true;
      state.camera.targetBoxes = [];
      state.camera.displayBoxes = [];
      state.camera.frameCount = 0;
      state.camera.fpsTimer = performance.now();
      cameraRenderLoop();
      cameraInferenceLoop();
    } catch (err) {
      const msg =
        err.name === "NotAllowedError"
          ? "Camera permission denied. Allow camera access in your browser settings and try again."
          : err.name === "NotFoundError"
          ? "No camera device found. Connect a camera or use image upload."
          : `Unable to start camera: ${err.message}`;
      showAlert("cam-error", msg, "error");
      toast("Camera access failed.", "error");
    }
  }

  function cameraRenderLoop() {
    if (!state.camera.running) return;
    const video = $("cam-video");
    const overlay = $("cam-overlay");
    if (video.readyState >= 2 && video.videoWidth > 0) {
      const targets = state.camera.targetBoxes;
      const prev = state.camera.displayBoxes;
      const alpha = 0.45;
      const next = [];
      const usedPrev = new Set();

      for (const tb of targets) {
        let bestIdx = -1;
        let bestScore = 0;
        for (let i = 0; i < prev.length; i++) {
          if (usedPrev.has(i) || prev[i].label !== tb.label) continue;
          const s = OpticDetector.iou(prev[i], tb);
          if (s > bestScore) {
            bestScore = s;
            bestIdx = i;
          }
        }
        if (bestIdx !== -1 && bestScore >= 0.1) {
          usedPrev.add(bestIdx);
          const pb = prev[bestIdx];
          next.push({
            ...tb,
            left: pb.left + (tb.left - pb.left) * alpha,
            top: pb.top + (tb.top - pb.top) * alpha,
            right: pb.right + (tb.right - pb.right) * alpha,
            bottom: pb.bottom + (tb.bottom - pb.bottom) * alpha,
          });
        } else {
          next.push({ ...tb });
        }
      }

      state.camera.displayBoxes = next;
      OpticDetector.drawDetections(overlay, video, next, false);
    }
    state.camera.rafId = requestAnimationFrame(cameraRenderLoop);
  }

  async function cameraInferenceLoop() {
    const video = $("cam-video");

    while (state.camera.running) {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        try {
          const models = getSelectedModels();
          const res = await OpticDetector.runModels(
            video,
            models,
            state.confidence,
            (msg) => showAlert("studio-status", msg, "info"),
            {
              useCamera: true,
              crossModelNms: models.length > 1,
              crossIouThreshold: 0.42,
            }
          );
          showAlert("studio-status", "");
          if (!state.camera.running) break;

          state.camera.targetBoxes = res.boxes;
          state.camera.lastMs = res.inferenceTimeMs;
          state.camera.lastWidth = res.width;
          state.camera.lastHeight = res.height;

          $("cam-ms-badge").textContent = `${res.inferenceTimeMs} ms`;
          $("cam-counts").innerHTML = `
            <span class="badge ${res.boxes.length ? "badge-emerald" : "badge-amber"}">Total: ${res.boxes.length}</span>
            ${formatClassCounts(res.classCounts)}
          `;
          $("cam-no-object").classList.toggle("hidden", res.boxes.length > 0);

          state.camera.frameCount += 1;
          const now = performance.now();
          if (now - state.camera.fpsTimer >= 1000) {
            const fps = (state.camera.frameCount * 1000) / (now - state.camera.fpsTimer);
            $("cam-fps-badge").textContent = `${fps.toFixed(1)} FPS`;
            state.camera.frameCount = 0;
            state.camera.fpsTimer = now;
          }
        } catch (err) {
          showAlert("cam-error", `Live inference error: ${err.message}`, "error");
          stopCamera();
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  function stopCamera() {
    state.camera.running = false;
    if (state.camera.rafId) {
      cancelAnimationFrame(state.camera.rafId);
      state.camera.rafId = null;
    }
    state.camera.targetBoxes = [];
    state.camera.displayBoxes = [];
    if (state.camera.stream) {
      state.camera.stream.getTracks().forEach((t) => t.stop());
      state.camera.stream = null;
    }
    const video = $("cam-video");
    if (video) video.srcObject = null;
    const overlay = $("cam-overlay");
    if (overlay && overlay.width && overlay.height) {
      overlay.getContext("2d").clearRect(0, 0, overlay.width, overlay.height);
    }
    showAlert("studio-status", "");
    if ($("cam-stage")) $("cam-stage").classList.add("hidden");
    if ($("cam-placeholder")) $("cam-placeholder").classList.remove("hidden");
    if ($("btn-cam-start")) $("btn-cam-start").disabled = false;
    if ($("btn-cam-stop")) $("btn-cam-stop").disabled = true;
    if ($("btn-cam-snapshot")) $("btn-cam-snapshot").disabled = true;
    if ($("cam-no-object")) $("cam-no-object").classList.add("hidden");
    if ($("cam-fps-badge")) $("cam-fps-badge").textContent = "— FPS";
    if ($("cam-ms-badge")) $("cam-ms-badge").textContent = "— ms";
  }

  async function saveCameraSnapshot() {
    if (!state.camera.running) return;
    const video = $("cam-video");
    const c = document.createElement("canvas");
    OpticDetector.drawDetections(c, video, state.camera.targetBoxes, true);
    const thumb = OpticDetector.createThumbnail(c, 320);
    const meta = getSelectedModelMeta();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

    try {
      const { detection } = await api("/api/detections", {
        method: "POST",
        body: JSON.stringify({
          model_id: meta.id,
          model_title: meta.title,
          source_type: "camera",
          image_name: `camera_snapshot_${stamp}.jpg`,
          image_width: state.camera.lastWidth,
          image_height: state.camera.lastHeight,
          confidence_threshold: state.confidence,
          inference_time_ms: state.camera.lastMs,
          detections_json: state.camera.targetBoxes,
          thumbnail_data: thumb,
        }),
      });
      toast(`Live camera snapshot saved (ID ${detection.id.slice(0, 8)}).`, "success");
    } catch (err) {
      toast("Failed to save snapshot: " + err.message, "error");
    }
  }

  // ==================== VIEW 3: HISTORY, SEARCH, FILTER, REPORTS (Features 11, 12, 17) ====================
  async function loadHistory() {
    const params = new URLSearchParams();
    const search = $("hist-search").value.trim();
    const model = $("hist-model").value;
    const cls = $("hist-class").value;
    const from = $("hist-date-from").value;
    const to = $("hist-date-to").value;

    if (search) params.set("search", search);
    if (model && model !== "all_filter") params.set("model_id", model);
    if (cls && cls !== "all") params.set("class_name", cls);
    if (from) {
      params.set("date_from", from);
      const start = new Date(`${from}T00:00:00`);
      if (!Number.isNaN(start.getTime())) params.set("start_iso", start.toISOString());
    }
    if (to) {
      params.set("date_to", to);
      const end = new Date(`${to}T23:59:59.999`);
      if (!Number.isNaN(end.getTime())) params.set("end_iso", end.toISOString());
    }

    try {
      const data = await api(`/api/detections?${params.toString()}`);
      state.historyRows = data.detections || [];
      state.historyTotalAccessible = data.total_accessible ?? state.historyRows.length;
      $("hist-count-label").textContent =
        state.historyRows.length === state.historyTotalAccessible
          ? `${state.historyRows.length} record${state.historyRows.length === 1 ? "" : "s"}`
          : `${state.historyRows.length} of ${state.historyTotalAccessible} records`;
      $("btn-export-csv").disabled = state.historyRows.length === 0;
      $("btn-export-pdf").disabled = state.historyRows.length === 0;
      $("btn-hist-delete-all").disabled = state.historyTotalAccessible === 0;
      const tbody = $("history-tbody");

      if (!state.historyRows.length) {
        tbody.innerHTML = `<tr><td colspan="8" class="muted">${
          state.historyTotalAccessible === 0 ? "No saved detections yet." : "No records match the active filters."
        }</td></tr>`;
        return;
      }

      tbody.innerHTML = state.historyRows
        .map(
          (r) => `
        <tr>
          <td>${
            r.thumbnail_data
              ? `<img class="thumb-sm" src="${r.thumbnail_data}" alt="Thumb" />`
              : `<span class="muted">—</span>`
          }</td>
          <td style="white-space:nowrap;">${escapeHtml(formatDateTime(r.created_at))}</td>
          <td><strong>${escapeHtml(r.model_title)}</strong></td>
          <td>
            <div style="font-weight:600;">${escapeHtml(r.image_name)}</div>
            <span class="badge badge-slate">${escapeHtml(r.source_type)}</span>
            ${r.feedback_count ? `<span class="badge badge-purple">Feedback: ${r.feedback_count}</span>` : ""}
          </td>
          <td>${formatClassCounts(r.class_counts)}</td>
          <td>${Math.round(Number(r.confidence_threshold) * 100)}%</td>
          <td>${r.inference_time_ms} ms</td>
          <td style="white-space:nowrap;">
            <button class="btn btn-secondary btn-sm" onclick="OpticApp.openDetectionDetail('${r.id}')" type="button">Open</button>
            <button class="btn btn-secondary btn-sm" onclick="OpticApp.openFeedbackModal('${r.id}')" type="button">Report</button>
            <button class="btn btn-danger btn-sm" onclick="OpticApp.deleteDetection('${r.id}')" type="button">Delete</button>
          </td>
        </tr>`
        )
        .join("");
    } catch (err) {
      toast("Failed to load history: " + err.message, "error");
    }
  }

  async function openDetectionDetail(id) {
    try {
      const { detection: d, feedback } = await api(`/api/detections/${id}`);
      const boxes = d.detections_json || [];
      const fbHtml = feedback.length
        ? feedback
            .map(
              (f) => `
            <div class="alert alert-warning" style="margin-bottom:8px;">
              <strong>${escapeHtml(f.issue_type)}</strong> · <span class="badge badge-slate">${escapeHtml(f.status)}</span>
              ${f.expected_label ? ` · Expected: <code>${escapeHtml(f.expected_label)}</code>` : ""}
              <div style="margin-top:4px;">${escapeHtml(f.notes)}</div>
              <div class="muted" style="font-size:0.75rem;">${escapeHtml(formatDateTime(f.created_at))}</div>
            </div>`
            )
            .join("")
        : `<p class="muted">No feedback submitted for this detection.</p>`;

      $("detail-content").innerHTML = `
        <div class="grid grid-2" style="margin-bottom:14px;">
          <div>
            ${
              d.thumbnail_data
                ? `<img src="${d.thumbnail_data}" style="width:100%;border-radius:8px;border:1px solid var(--border);background:#060912;" />`
                : `<div class="canvas-frame"><span class="muted">No preview stored</span></div>`
            }
          </div>
          <div>
            <p style="margin:0 0 6px;"><strong>Record ID:</strong> <code>${escapeHtml(d.id)}</code></p>
            <p style="margin:0 0 6px;"><strong>Date &amp; Time:</strong> ${escapeHtml(formatDateTime(d.created_at))}</p>
            <p style="margin:0 0 6px;"><strong>Model:</strong> ${escapeHtml(d.model_title)} (<code>${escapeHtml(d.model_id)}</code>)</p>
            <p style="margin:0 0 6px;"><strong>Image:</strong> ${escapeHtml(d.image_name)} (${d.image_width || "?"}×${d.image_height || "?"})</p>
            <p style="margin:0 0 6px;"><strong>Source:</strong> ${escapeHtml(d.source_type)}</p>
            <p style="margin:0 0 6px;"><strong>Threshold:</strong> ${Math.round(Number(d.confidence_threshold) * 100)}%</p>
            <p style="margin:0 0 6px;"><strong>Inference Time:</strong> ${d.inference_time_ms} ms</p>
            <p style="margin:0 0 10px;"><strong>Total Objects:</strong> ${d.total_objects}</p>
            <div class="count-chips" style="margin-bottom:12px;">${formatClassCounts(d.class_counts)}</div>
            <button class="btn btn-primary btn-sm" onclick="OpticApp.closeModal('modal-detail'); OpticApp.openFeedbackModal('${d.id}')" type="button">
              Submit Feedback on This Record
            </button>
          </div>
        </div>
        <h4 style="margin:10px 0 6px;">Stored Detections (${boxes.length})</h4>
        <div class="table-wrap" style="margin-bottom:14px;">
          <table>
            <thead><tr><th>#</th><th>Label</th><th>Confidence</th><th>Box [x1,y1,x2,y2]</th></tr></thead>
            <tbody>
              ${
                boxes.length
                  ? boxes
                      .map(
                        (b, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(b.label)}</td><td>${(b.score * 100).toFixed(1)}%</td><td><code>[${b.left}, ${b.top}, ${b.right}, ${b.bottom}]</code></td></tr>`
                      )
                      .join("")
                  : `<tr><td colspan="4" class="muted">No objects detected in this saved run.</td></tr>`
              }
            </tbody>
          </table>
        </div>
        <h4 style="margin:10px 0 6px;">Linked Feedback (${feedback.length})</h4>
        ${fbHtml}
      `;
      openModal("modal-detail");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openConfirmModal({ title, message, okLabel = "Delete", requireDeleteWord = false, showAdminScope = false, onConfirm }) {
    $("confirm-title").textContent = title;
    $("confirm-message").textContent = message;
    const okBtn = $("confirm-ok-btn");
    okBtn.textContent = okLabel;
    const typeWrap = $("confirm-type-wrap");
    const typeInput = $("confirm-type-input");
    const scopeWrap = $("confirm-scope-wrap");
    const scopeSel = $("confirm-scope");

    scopeWrap.classList.toggle("hidden", !showAdminScope);
    if (showAdminScope) scopeSel.value = "mine";

    typeWrap.classList.toggle("hidden", !requireDeleteWord);
    typeInput.value = "";
    okBtn.disabled = requireDeleteWord;

    typeInput.oninput = () => {
      if (requireDeleteWord) {
        okBtn.disabled = typeInput.value.trim().toUpperCase() !== "DELETE";
      }
    };
    typeInput.onkeydown = (e) => {
      if (e.key === "Enter" && !okBtn.disabled) {
        e.preventDefault();
        okBtn.click();
      }
    };

    state.confirmCallback = async () => {
      okBtn.disabled = true;
      try {
        await onConfirm({ scope: showAdminScope ? scopeSel.value : "mine" });
        closeModal("modal-confirm");
      } finally {
        okBtn.disabled = false;
      }
    };
    openModal("modal-confirm");
  }

  function deleteDetection(id) {
    openConfirmModal({
      title: "Delete Record",
      message: "Permanently delete this detection record and any linked feedback?",
      okLabel: "Delete Record",
      onConfirm: async () => {
        try {
          await api(`/api/detections/${id}`, { method: "DELETE" });
          toast("Record deleted.", "success");
          loadHistory();
        } catch (err) {
          toast(err.message, "error");
        }
      },
    });
  }

  function openDeleteAllHistoryModal() {
    const isAdmin = state.user?.role === "admin";
    openConfirmModal({
      title: "Delete All History",
      message: isAdmin
        ? `Permanently delete saved detection records and linked feedback (${state.historyTotalAccessible} total accessible). Choose scope below.`
        : `Permanently delete all ${state.historyTotalAccessible} of your saved detection records and linked feedback. This cannot be undone.`,
      okLabel: "Delete All",
      requireDeleteWord: true,
      showAdminScope: isAdmin,
      onConfirm: async ({ scope }) => {
        try {
          const data = await api(`/api/detections?scope=${encodeURIComponent(scope)}`, { method: "DELETE" });
          toast(`Deleted ${data.deleted_count} record(s).`, "success");
          loadHistory();
        } catch (err) {
          toast(err.message, "error");
        }
      },
    });
  }

  // Feature 17: CSV & PDF Report Generation
  function exportHistoryCsv() {
    if (!state.historyRows.length) {
      toast("No records to export.", "error");
      return;
    }
    const headers = [
      "ID",
      "Date_Time",
      "Model_ID",
      "Model_Title",
      "Source",
      "Image_Name",
      "Threshold",
      "Inference_Time_ms",
      "Total_Objects",
      "Class_Counts",
      "No_Object_Detected",
    ];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = state.historyRows.map((r) => [
      r.id,
      r.created_at,
      r.model_id,
      r.model_title,
      r.source_type,
      r.image_name,
      r.confidence_threshold,
      r.inference_time_ms,
      r.total_objects,
      JSON.stringify(r.class_counts || {}),
      r.no_object_detected,
    ]);
    const csv = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `optichub_detection_report_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`Exported ${state.historyRows.length} record(s) to CSV.`, "success");
  }

  function exportHistoryPdf() {
    if (!state.historyRows.length) {
      toast("No records to export.", "error");
      return;
    }
    if (!window.jspdf || !window.jspdf.jsPDF) {
      toast("PDF library not loaded yet. Please retry.", "error");
      return;
    }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: "landscape" });
    doc.setFontSize(16);
    doc.text("OpticHub — Object Detection Report", 14, 16);
    doc.setFontSize(10);
    doc.setTextColor(100);
    const totalObjs = state.historyRows.reduce((acc, r) => acc + Number(r.total_objects || 0), 0);
    doc.text(
      `Generated: ${new Date().toLocaleString()}   |   User: ${state.user.full_name} (${state.user.email})   |   Records: ${state.historyRows.length}   |   Total Objects: ${totalObjs}`,
      14,
      23
    );

    const body = state.historyRows.map((r) => [
      formatDateTime(r.created_at),
      r.model_title,
      r.image_name,
      r.source_type,
      `${Math.round(Number(r.confidence_threshold) * 100)}%`,
      `${r.inference_time_ms} ms`,
      String(r.total_objects),
      Object.entries(r.class_counts || {})
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ") || "None (0)",
    ]);

    doc.autoTable({
      startY: 28,
      head: [["Date & Time", "Model", "Image", "Source", "Threshold", "Inference", "Total", "Class Breakdown"]],
      body,
      styles: { fontSize: 8.5 },
      headStyles: { fillColor: [15, 23, 42] },
    });

    doc.save(`optichub_detection_report_${new Date().toISOString().slice(0, 10)}.pdf`);
    toast(`Exported ${state.historyRows.length} record(s) to PDF.`, "success");
  }

  // ==================== VIEW 4: ANALYTICS (Feature 13) ====================
  function destroyChart(key) {
    if (state.charts[key]) {
      state.charts[key].destroy();
      delete state.charts[key];
    }
  }

  async function loadAnalytics() {
    const params = new URLSearchParams();
    const model = $("ana-model").value;
    const cls = $("ana-class").value;
    const from = $("ana-from").value;
    const to = $("ana-to").value;
    if (model && model !== "all_filter") params.set("model_id", model);
    if (cls && cls !== "all") params.set("class_name", cls);
    if (from) {
      params.set("date_from", from);
      const start = new Date(`${from}T00:00:00`);
      if (!Number.isNaN(start.getTime())) params.set("start_iso", start.toISOString());
    }
    if (to) {
      params.set("date_to", to);
      const end = new Date(`${to}T23:59:59.999`);
      if (!Number.isNaN(end.getTime())) params.set("end_iso", end.toISOString());
    }
    params.set("tz_offset", String(new Date().getTimezoneOffset()));

    try {
      const data = await api(`/api/analytics?${params.toString()}`);
      const s = data.summary || {};
      $("ana-runs").textContent = s.total_runs ?? 0;
      $("ana-objects").textContent = s.total_objects ?? 0;
      $("ana-zero").textContent = s.zero_detection_runs ?? 0;
      $("ana-ms").textContent = `${s.avg_inference_ms ?? 0} ms`;

      const chartText = "#cbd5e1";
      const gridColor = "rgba(148,163,184,0.14)";

      destroyChart("byModel");
      state.charts.byModel = new Chart($("chart-by-model"), {
        type: "bar",
        data: {
          labels: ["M1: Screwdriver", "M2: Shirt", "M3: Shorts", "All 3 Models"],
          datasets: [
            {
              label: "Saved Runs",
              data: [
                data.by_model.screwdriver || 0,
                data.by_model.shirt || 0,
                data.by_model.shorts || 0,
                data.by_model.all || 0,
              ],
              backgroundColor: ["#22d3ee", "#10b981", "#f59e0b", "#a78bfa"],
              borderRadius: 6,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { color: chartText }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: chartText, precision: 0 }, grid: { color: gridColor } },
          },
        },
      });

      destroyChart("byClass");
      const classKeys = Object.keys(data.by_class || {});
      const classVals = classKeys.map((k) => data.by_class[k]);
      const hasClassData = classVals.some((v) => Number(v) > 0);
      if ($("chart-class-empty")) $("chart-class-empty").classList.toggle("hidden", hasClassData);
      state.charts.byClass = new Chart($("chart-by-class"), {
        type: "doughnut",
        data: {
          labels: hasClassData ? classKeys : ["No data"],
          datasets: [
            {
              data: hasClassData ? classVals : [1],
              backgroundColor: hasClassData ? ["#22d3ee", "#10b981", "#f59e0b", "#a78bfa"] : ["#1e293b"],
              borderColor: "#151f33",
              borderWidth: 2,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: hasClassData, position: "bottom", labels: { color: chartText } },
            tooltip: { enabled: hasClassData },
          },
        },
      });

      destroyChart("timeline");
      const tl = data.timeline || [];
      if ($("chart-timeline-empty")) $("chart-timeline-empty").classList.toggle("hidden", tl.length > 0);
      state.charts.timeline = new Chart($("chart-timeline"), {
        type: "line",
        data: {
          labels: tl.map((t) => t.date),
          datasets: [
            {
              label: "Detection Runs",
              data: tl.map((t) => t.runs),
              borderColor: "#22d3ee",
              backgroundColor: "rgba(34,211,238,0.18)",
              tension: 0.25,
              fill: true,
            },
            {
              label: "Objects Detected",
              data: tl.map((t) => t.objects),
              borderColor: "#10b981",
              backgroundColor: "rgba(16,185,129,0.12)",
              tension: 0.25,
              fill: false,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { labels: { color: chartText } } },
          scales: {
            x: { ticks: { color: chartText }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: chartText, precision: 0 }, grid: { color: gridColor } },
          },
        },
      });

      // Reconciliation table
      const rows = [
        ...Object.entries(data.by_model || {}).map(([k, v]) => ["Model Runs", k, v]),
        ...Object.entries(data.by_class || {}).map(([k, v]) => ["Class Objects", k, v]),
        ...Object.entries(data.by_source || {}).map(([k, v]) => ["Input Source", k, v]),
      ];
      $("ana-reconcile-body").innerHTML = rows
        .map(([cat, k, v]) => `<tr><td>${escapeHtml(cat)}</td><td><code>${escapeHtml(k)}</code></td><td><strong>${v}</strong></td></tr>`)
        .join("");
    } catch (err) {
      toast("Failed to load analytics: " + err.message, "error");
    }
  }

  // ==================== VIEW 5: MODEL PERFORMANCE (Feature 14) ====================
  function renderPerformanceView() {
    const tbody = $("perf-table-body");
    tbody.innerHTML = state.models
      .map((m) => {
        const mt = m.metrics || {};
        return `
        <tr>
          <td><strong>${escapeHtml(m.code)}: ${escapeHtml(m.title)}</strong></td>
          <td><code>0: ${escapeHtml(m.labels[0])}</code></td>
          <td>${m.dataset?.test_images ?? "—"}</td>
          <td>${((mt.precision || 0) * 100).toFixed(2)}%</td>
          <td>${((mt.recall || 0) * 100).toFixed(2)}%</td>
          <td><strong>${((mt.f1 || 0) * 100).toFixed(2)}%</strong></td>
          <td><span class="badge badge-emerald">${((mt.map50 || 0) * 100).toFixed(2)}%</span></td>
          <td>${((mt.map50_95 || 0) * 100).toFixed(2)}%</td>
        </tr>`;
      })
      .join("");

    destroyChart("perfCompare");
    const chartText = "#cbd5e1";
    const gridColor = "rgba(148,163,184,0.14)";
    state.charts.perfCompare = new Chart($("chart-perf-compare"), {
      type: "bar",
      data: {
        labels: state.models.map((m) => `${m.code}: ${m.labels[0]}`),
        datasets: [
          { label: "Precision (%)", data: state.models.map((m) => +((m.metrics?.precision || 0) * 100).toFixed(2)), backgroundColor: "#22d3ee" },
          { label: "Recall (%)", data: state.models.map((m) => +((m.metrics?.recall || 0) * 100).toFixed(2)), backgroundColor: "#10b981" },
          { label: "F1-Score (%)", data: state.models.map((m) => +((m.metrics?.f1 || 0) * 100).toFixed(2)), backgroundColor: "#a78bfa" },
          { label: "mAP@0.50 (%)", data: state.models.map((m) => +((m.metrics?.map50 || 0) * 100).toFixed(2)), backgroundColor: "#f59e0b" },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: chartText } } },
        scales: {
          x: { ticks: { color: chartText }, grid: { display: false } },
          y: { beginAtZero: true, max: 100, ticks: { color: chartText }, grid: { color: gridColor } },
        },
      },
    });

    $("perf-plots-grid").innerHTML = state.models
      .map(
        (m) => `
      <div class="card card-flex">
        <div class="card-header">
          <h4 class="card-title">${escapeHtml(m.code)}: ${escapeHtml(m.title)}</h4>
          <span class="badge badge-slate">Test Split</span>
        </div>
        <div style="margin-bottom:12px;">
          <div class="muted" style="margin-bottom:4px;">Confusion Matrix</div>
          <img class="plot-img" title="Click to enlarge" src="${escapeHtml(m.metrics?.confusion_matrix || "")}" alt="${escapeHtml(m.code)} Confusion Matrix"
               onclick="OpticApp.openLightbox('${escapeHtml(m.code)} — Confusion Matrix', '${escapeHtml(m.metrics?.confusion_matrix || "")}')" />
        </div>
        <div class="flex-row mt-auto">
          <button class="btn btn-secondary btn-sm" onclick="OpticApp.openLightbox('${escapeHtml(m.code)} — PR Curve', '${escapeHtml(m.metrics?.pr_curve || "")}')" type="button">PR Curve</button>
          <button class="btn btn-secondary btn-sm" onclick="OpticApp.openLightbox('${escapeHtml(m.code)} — Training Log', '${escapeHtml(m.metrics?.training_curves || "")}')" type="button">Training Log</button>
        </div>
      </div>`
      )
      .join("");
  }

  function openLightbox(title, src) {
    $("lightbox-title").textContent = title;
    $("lightbox-img").src = src;
    openModal("modal-lightbox");
  }

  // ==================== VIEW 6: MODEL INFO PAGE (Feature 23) ====================
  function renderModelInfoView() {
    $("model-info-grid").innerHTML = state.models
      .map(
        (m) => `
      <div class="card card-flex">
        <div class="flex-row" style="justify-content:space-between; margin-bottom:10px;">
          <span class="badge badge-cyan">${escapeHtml(m.code)}</span>
          <span class="badge badge-slate">${Number(m.onnx_size_mb || 0).toFixed(1)} MB</span>
        </div>
        <h3 style="margin:0 0 6px;">${escapeHtml(m.title)}</h3>
        <p class="muted" style="margin:0 0 12px;">${escapeHtml(m.description)}</p>
        <table style="font-size:0.83rem; margin-bottom:14px;">
          <tr><th>Architecture</th><td>${escapeHtml(m.architecture)}</td></tr>
          <tr><th>Input Size</th><td>${m.size}×${m.size} (upload) / ${m.cam_size || m.size}×${m.cam_size || m.size} (camera)</td></tr>
          <tr><th>Class Mapping</th><td><code>0: ${escapeHtml(m.labels[0])}</code></td></tr>
          <tr><th>Dataset Source</th><td>${
            Array.isArray(m.dataset?.sources) && m.dataset.sources.length
              ? m.dataset.sources
                  .map(
                    (s) =>
                      `<div style="margin-bottom:2px;">${
                        s.url
                          ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name)}</a>`
                          : `<span>${escapeHtml(s.name)}</span>`
                      } <span class="muted">(${escapeHtml(s.license)})</span></div>`
                  )
                  .join("")
              : `<a href="${escapeHtml(m.dataset?.source || "#")}" target="_blank" rel="noopener">${escapeHtml(m.dataset?.project || "Roboflow")} v${escapeHtml(m.dataset?.version || "1")}</a> (${escapeHtml(m.dataset?.license || "CC BY 4.0")})`
          }</td></tr>
          <tr><th>Usable Images</th><td>${m.dataset?.usable_images} (Train ${m.dataset?.train_images} / Val ${m.dataset?.val_images} / Test ${m.dataset?.test_images}${m.dataset?.negative_images != null ? ` · Negatives: ${m.dataset.negative_images}` : ""})</td></tr>
          <tr><th>Annotated Boxes</th><td>${m.dataset?.total_boxes} bounding boxes</td></tr>
          <tr><th>Training</th><td>${m.training?.epochs} epochs · batch ${m.training?.batch}${m.training?.finetune_epochs ? ` (+${m.training.finetune_epochs} fine-tune)` : ""} · seed ${m.training?.seed}</td></tr>
          <tr><th>Checkpoint</th><td><code>${escapeHtml(m.training?.checkpoint || "")}</code></td></tr>
        </table>
        <div class="alert alert-warning mt-auto" style="margin-bottom:0; font-size:0.81rem;">
          <strong>Limitations:</strong> ${escapeHtml(m.limitations)}
        </div>
      </div>`
      )
      .join("");
  }

  // ==================== VIEW 7: ADMIN USER MANAGEMENT & FEEDBACK (Features 3 & 18) ====================
  async function loadAdminAndFeedback() {
    showAlert("admin-access-banner", "");
    const isAdmin = state.user.role === "admin";
    $("admin-users-card").classList.toggle("hidden", !isAdmin);
    $("btn-user-check-admin").classList.toggle("hidden", isAdmin);
    $("feedback-card-title").textContent = isAdmin ? "Feedback" : "My Feedback";

    await loadFeedbackList();
    if (!isAdmin) return;

    try {
      const { users } = await api("/api/users");
      $("admin-users-tbody").innerHTML = users
        .map((u) => {
          const isSelf = u.id === state.user.id;
          return `
          <tr>
            <td><strong>${escapeHtml(u.full_name)}</strong> ${isSelf ? `<span class="badge badge-slate">You</span>` : ""}</td>
            <td>${escapeHtml(u.email)}</td>
            <td><span class="badge ${u.role === "admin" ? "badge-emerald" : "badge-cyan"}">${escapeHtml(u.role.toUpperCase())}</span></td>
            <td><span class="badge ${u.is_active ? "badge-emerald" : "badge-rose"}">${u.is_active ? "Active" : "Disabled"}</span></td>
            <td>${u.detection_count}</td>
            <td>${escapeHtml(formatDateTime(u.created_at))}</td>
            <td style="white-space:nowrap;">
              ${
                isSelf
                  ? `<span class="muted">Protected self</span>`
                  : `
                  <button class="btn btn-secondary btn-sm" onclick="OpticApp.toggleUserRole('${u.id}', '${u.role === "admin" ? "user" : "admin"}')" type="button">
                    Make ${u.role === "admin" ? "User" : "Admin"}
                  </button>
                  <button class="btn btn-secondary btn-sm" onclick="OpticApp.toggleUserActive('${u.id}', ${!u.is_active})" type="button">
                    ${u.is_active ? "Disable" : "Enable"}
                  </button>
                  <button class="btn btn-danger btn-sm" onclick="OpticApp.deleteUser('${u.id}', '${escapeHtml(u.email)}')" type="button">Delete</button>
                `
              }
            </td>
          </tr>`;
        })
        .join("");
    } catch (err) {
      showAlert("admin-access-banner", err.message, "error");
    }
  }

  async function verifyAdminAccess() {
    try {
      const { users } = await api("/api/users");
      showAlert("admin-access-banner", `Access Granted (HTTP 200): Verified Administrator role. ${users.length} account(s) retrieved.`, "success");
    } catch (err) {
      showAlert("admin-access-banner", `Access Denied (HTTP ${err.status || 403}): ${err.message}`, "error");
    }
  }

  async function toggleUserRole(id, nextRole) {
    try {
      await api(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify({ role: nextRole }) });
      toast(`Updated user role to ${nextRole}.`, "success");
      loadAdminAndFeedback();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function toggleUserActive(id, nextActive) {
    try {
      await api(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify({ is_active: nextActive }) });
      toast(nextActive ? "Account enabled." : "Account disabled.", "success");
      loadAdminAndFeedback();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function deleteUser(id, email) {
    openConfirmModal({
      title: "Delete User",
      message: `Permanently delete "${email}" and all of their saved records and feedback?`,
      okLabel: "Delete User",
      onConfirm: async () => {
        try {
          await api(`/api/users/${id}`, { method: "DELETE" });
          toast("User deleted.", "success");
          loadAdminAndFeedback();
        } catch (err) {
          toast(err.message, "error");
        }
      },
    });
  }

  async function loadFeedbackList() {
    try {
      const { feedback } = await api("/api/feedback");
      const tbody = $("feedback-tbody");
      if (!feedback.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="muted">No feedback yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = feedback
        .map(
          (f) => `
        <tr>
          <td style="white-space:nowrap;">${escapeHtml(formatDateTime(f.created_at))}</td>
          <td>
            <button class="btn btn-secondary btn-sm" onclick="OpticApp.openDetectionDetail('${f.detection_id}')" type="button">
              ${escapeHtml(f.detection?.image_name || f.detection_id.slice(0, 8))}
            </button>
            <div class="muted" style="font-size:0.75rem;">${escapeHtml(f.detection?.model_title || "")}</div>
          </td>
          <td><span class="badge badge-amber">${escapeHtml(f.issue_type)}</span></td>
          <td>${escapeHtml(f.expected_label || "—")}</td>
          <td>${escapeHtml(f.notes)}</td>
          <td>
            ${
              state.user.role === "admin"
                ? `<select class="select" style="padding:4px 8px;width:auto;" onchange="OpticApp.updateFeedbackStatus('${f.id}', this.value)">
                    <option value="open" ${f.status === "open" ? "selected" : ""}>open</option>
                    <option value="reviewed" ${f.status === "reviewed" ? "selected" : ""}>reviewed</option>
                    <option value="resolved" ${f.status === "resolved" ? "selected" : ""}>resolved</option>
                  </select>`
                : `<span class="badge badge-slate">${escapeHtml(f.status)}</span>`
            }
          </td>
        </tr>`
        )
        .join("");
    } catch (err) {
      toast("Failed to load feedback: " + err.message, "error");
    }
  }

  async function updateFeedbackStatus(id, status) {
    try {
      await api(`/api/feedback/${id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      toast(`Feedback marked as ${status}.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openFeedbackModal(detectionId) {
    $("fb-detection-id").value = detectionId;
    $("fb-detection-label").textContent = detectionId;
    $("fb-expected").value = "";
    $("fb-notes").value = "";
    showAlert("fb-error", "");
    openModal("modal-feedback");
  }

  // ==================== EVENT BINDINGS ====================
  function bindEvents() {
    // Auth tabs
    $("tab-login").addEventListener("click", () => {
      $("tab-login").classList.add("active");
      $("tab-register").classList.remove("active");
      $("login-form").classList.remove("hidden");
      $("register-form").classList.add("hidden");
      showAlert("auth-alert", "");
    });

    $("tab-register").addEventListener("click", () => {
      $("tab-register").classList.add("active");
      $("tab-login").classList.remove("active");
      $("register-form").classList.remove("hidden");
      $("login-form").classList.add("hidden");
      showAlert("auth-alert", "");
    });

    // Login form
    $("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showAlert("auth-alert", "");
      $("login-submit").disabled = true;
      try {
        const data = await api("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email: $("login-email").value.trim(),
            password: $("login-password").value,
          }),
        });
        state.token = data.token;
        state.user = data.user;
        sessionStorage.setItem(TOKEN_KEY, data.token);
        resetPasswordFields();
        showAppShell();
        navigate("dashboard", false);
        try { history.replaceState({ view: "dashboard" }, "", "#dashboard"); } catch { /* ignore */ }
        toast(`Welcome back, ${data.user.full_name}!`, "success");
      } catch (err) {
        showAlert("auth-alert", err.message, "error");
      } finally {
        $("login-submit").disabled = false;
      }
    });

    // Register form
    $("register-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showAlert("auth-alert", "");
      $("reg-submit").disabled = true;
      try {
        const data = await api("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({
            full_name: $("reg-name").value.trim(),
            email: $("reg-email").value.trim(),
            password: $("reg-password").value,
          }),
        });
        state.token = data.token;
        state.user = data.user;
        sessionStorage.setItem(TOKEN_KEY, data.token);
        resetPasswordFields();
        if ($("reg-first-admin-note")) $("reg-first-admin-note").classList.add("hidden");
        showAppShell();
        navigate("dashboard", false);
        try { history.replaceState({ view: "dashboard" }, "", "#dashboard"); } catch { /* ignore */ }
        toast(data.message || "Account created!", "success");
      } catch (err) {
        showAlert("auth-alert", err.message, "error");
      } finally {
        $("reg-submit").disabled = false;
      }
    });

    $("btn-logout").addEventListener("click", () => handleLogout(false));

    // Sidebar nav & mobile toggle
    document.querySelectorAll(".nav-item").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.view));
    });
    $("quick-detect-btn").addEventListener("click", () => navigate("studio"));
    $("menu-toggle").addEventListener("click", () => {
      $("sidebar").classList.toggle("open");
      $("sidebar-overlay").classList.toggle("open");
    });
    $("sidebar-overlay").addEventListener("click", () => {
      $("sidebar").classList.remove("open");
      $("sidebar-overlay").classList.remove("open");
    });

    // Studio controls
    $("model-select").addEventListener("change", () => {
      updateActiveClassesBadge();
      state.single.rawCandidates = null;
      if ($("btn-resave-single")) $("btn-resave-single").classList.add("hidden");
      if (state.single.img) {
        $("single-saved-badge").textContent = "Model changed — run again";
        $("single-saved-badge").className = "badge badge-amber";
      }
      if (state.camera.running) {
        state.camera.targetBoxes = [];
        state.camera.displayBoxes = [];
      }
    });
    $("conf-slider").addEventListener("input", (e) => handleThresholdChange(e.target.value));

    document.querySelectorAll(".mode-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        const mode = tab.dataset.mode;
        if (mode !== "camera") stopCamera();
        state.studioMode = mode;
        document.querySelectorAll(".mode-tab").forEach((t) => t.classList.toggle("active", t === tab));
        ["single", "batch", "camera"].forEach((m) => $(`mode-${m}`).classList.toggle("hidden", m !== mode));
        showAlert("studio-error", "");
      });
    });

    // Single upload dropzone
    const singleDrop = $("single-dropzone");
    const singleInput = $("single-file-input");
    singleDrop.addEventListener("click", () => singleInput.click());
    singleDrop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        singleInput.click();
      }
    });
    singleDrop.addEventListener("dragover", (e) => {
      e.preventDefault();
      singleDrop.classList.add("dragover");
    });
    singleDrop.addEventListener("dragleave", () => singleDrop.classList.remove("dragover"));
    singleDrop.addEventListener("drop", (e) => {
      e.preventDefault();
      singleDrop.classList.remove("dragover");
      if (e.dataTransfer.files[0]) handleSingleFileSelected(e.dataTransfer.files[0]);
    });
    singleInput.addEventListener("change", (e) => {
      if (e.target.files[0]) handleSingleFileSelected(e.target.files[0]);
      e.target.value = "";
    });

    document.querySelectorAll(".sample-btn").forEach((btn) => {
      btn.addEventListener("click", () => loadSample(btn.dataset.sample));
    });

    $("btn-run-single").addEventListener("click", runSingleDetection);
    $("btn-download-single").addEventListener("click", downloadSingleAnnotated);
    $("btn-feedback-single").addEventListener("click", () => {
      if (state.single.savedId) openFeedbackModal(state.single.savedId);
    });
    $("btn-resave-single").addEventListener("click", async () => {
      if (!state.single.rawCandidates || !state.single.lastResult) return;
      const filtered = OpticDetector.applyThresholdAndNms(
        state.single.rawCandidates,
        state.confidence,
        0.45,
        state.single.modelId === "all",
        0.42
      );
      await saveSingleResultToDb(
        filtered,
        state.single.lastResult.inferenceTimeMs,
        state.single.lastResult.width,
        state.single.lastResult.height
      );
    });

    // Batch upload dropzone
    const batchDrop = $("batch-dropzone");
    const batchInput = $("batch-file-input");
    batchDrop.addEventListener("click", () => batchInput.click());
    batchDrop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        batchInput.click();
      }
    });
    batchDrop.addEventListener("dragover", (e) => {
      e.preventDefault();
      batchDrop.classList.add("dragover");
    });
    batchDrop.addEventListener("dragleave", () => batchDrop.classList.remove("dragover"));
    batchDrop.addEventListener("drop", (e) => {
      e.preventDefault();
      batchDrop.classList.remove("dragover");
      handleBatchFilesSelected(e.dataTransfer.files);
    });
    batchInput.addEventListener("change", (e) => {
      handleBatchFilesSelected(e.target.files);
      e.target.value = "";
    });
    $("btn-run-batch").addEventListener("click", runBatchDetection);
    $("btn-clear-batch").addEventListener("click", () => {
      state.batch.files = [];
      state.batch.results = [];
      $("batch-results-grid").innerHTML = "";
      $("batch-summary").textContent = "No batch files selected.";
      $("btn-run-batch").disabled = true;
    });

    // Camera controls
    $("btn-cam-start").addEventListener("click", startCamera);
    $("btn-cam-stop").addEventListener("click", stopCamera);
    $("btn-cam-snapshot").addEventListener("click", saveCameraSnapshot);

    // History controls
    $("btn-hist-apply").addEventListener("click", loadHistory);
    $("hist-search").addEventListener("keydown", (e) => {
      if (e.key === "Enter") loadHistory();
    });
    $("btn-hist-reset").addEventListener("click", () => {
      $("hist-search").value = "";
      $("hist-model").value = "all_filter";
      $("hist-class").value = "all";
      $("hist-date-from").value = "";
      $("hist-date-to").value = "";
      loadHistory();
    });
    $("btn-export-csv").addEventListener("click", exportHistoryCsv);
    $("btn-export-pdf").addEventListener("click", exportHistoryPdf);
    $("btn-hist-delete-all").addEventListener("click", openDeleteAllHistoryModal);
    $("confirm-ok-btn").addEventListener("click", () => {
      if (typeof state.confirmCallback === "function") state.confirmCallback();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        ["modal-confirm", "modal-feedback", "modal-detail", "modal-lightbox"].forEach(closeModal);
      }
    });

    // Analytics
    $("btn-ana-refresh").addEventListener("click", loadAnalytics);
    $("btn-ana-reset").addEventListener("click", () => {
      $("ana-model").value = "all_filter";
      $("ana-class").value = "all";
      $("ana-from").value = "";
      $("ana-to").value = "";
      loadAnalytics();
    });

    // Password visibility toggles (Sign In & Create Account)
    document.querySelectorAll(".password-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = $(btn.dataset.target);
        if (!input) return;
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        btn.innerHTML = showing ? EYE_OPEN_SVG : EYE_OFF_SVG;
        btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
      });
    });

    // Browser Back/Forward hash navigation & protected-route guard
    const syncRouteFromHash = () => {
      const hasToken = Boolean(sessionStorage.getItem(TOKEN_KEY) && state.user);
      const targetView = getHashView();
      if (!hasToken) {
        if (!$("app-shell").classList.contains("hidden")) {
          handleLogout(true, "Session ended. Please sign in again.");
        } else if (targetView) {
          try { history.replaceState({ view: "login" }, "", "#login"); } catch { /* ignore */ }
          showAuthScreen("Please sign in to access that page.");
        }
        return;
      }
      if (targetView && targetView !== state.currentView) {
        navigate(targetView, false);
      } else if (!targetView) {
        // Signed-in user hit Back past #dashboard onto #login -> stay on dashboard (or keep history clean)
        navigate("dashboard", false);
        try { history.replaceState({ view: "dashboard" }, "", "#dashboard"); } catch { /* ignore */ }
      }
    };
    window.addEventListener("popstate", syncRouteFromHash);
    window.addEventListener("hashchange", syncRouteFromHash);

    // Back-Forward Cache (bfcache) guard after Sign Out
    window.addEventListener("pageshow", () => {
      if (!sessionStorage.getItem(TOKEN_KEY) && (!$("app-shell").classList.contains("hidden") || state.user)) {
        handleLogout(true, "Session ended. Please sign in again.");
      }
    });

    // Admin & Feedback
    $("btn-test-admin-api").addEventListener("click", verifyAdminAccess);
    $("btn-user-check-admin").addEventListener("click", verifyAdminAccess);
    $("btn-refresh-feedback").addEventListener("click", loadFeedbackList);

    $("feedback-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showAlert("fb-error", "");
      $("fb-submit").disabled = true;
      try {
        await api("/api/feedback", {
          method: "POST",
          body: JSON.stringify({
            detection_id: $("fb-detection-id").value,
            issue_type: $("fb-issue-type").value,
            expected_label: $("fb-expected").value.trim(),
            notes: $("fb-notes").value.trim(),
          }),
        });
        closeModal("modal-feedback");
        toast("Feedback saved and linked to detection record.", "success");
        if (state.currentView === "history") loadHistory();
        if (state.currentView === "admin") loadFeedbackList();
      } catch (err) {
        showAlert("fb-error", err.message, "error");
      } finally {
        $("fb-submit").disabled = false;
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    initAuth();
  });

  return {
    navigate,
    launchModel,
    openDetectionDetail,
    deleteDetection,
    openFeedbackModal,
    openLightbox,
    closeModal,
    toggleUserRole,
    toggleUserActive,
    deleteUser,
    updateFeedbackStatus,
  };
})();
