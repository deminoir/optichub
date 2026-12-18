"use strict";

/**
 * OpticDetector — Browser-side YOLO11 ONNX inference engine powered by ONNX Runtime Web (WASM).
 * Supports single images, batch uploads, and continuous live webcam/camera video frames.
 * Timing note (Feature 15): inferenceTimeMs measures pure model forward-pass time
 * (`performance.now()` immediately before and after `session.run()`), excluding network I/O.
 */
const OpticDetector = (() => {
  const sessionCache = new Map();
  const loadingPromises = new Map();
  let ortConfigured = false;

  const CLASS_COLORS = {
    screwdriver: "#22d3ee", // cyan
    shirt: "#10b981",       // emerald
    shorts: "#f59e0b",      // amber
  };

  function getColorForLabel(label) {
    return CLASS_COLORS[String(label || "").toLowerCase()] || "#a78bfa";
  }

  function ensureOrtConfigured() {
    if (ortConfigured) return;
    if (typeof ort === "undefined") {
      throw new Error("ONNX Runtime Web failed to load. Check /vendor/ort.wasm.min.js.");
    }
    ort.env.wasm.wasmPaths = "/vendor/";
    ort.env.wasm.numThreads = 1; // Stable across browsers without requiring COOP/COEP headers
    ortConfigured = true;
  }

  async function getSession(model, onStatus, useCamera = false) {
    ensureOrtConfigured();
    const isCam = Boolean(useCamera && model.cam_file);
    const cacheKey = isCam ? `${model.id}::cam` : model.id;
    const fileUrl = isCam ? model.cam_file : model.file;

    if (sessionCache.has(cacheKey)) {
      return sessionCache.get(cacheKey);
    }
    if (loadingPromises.has(cacheKey)) {
      return loadingPromises.get(cacheKey);
    }
    if (onStatus) onStatus(`Loading ${model.title}...`);
    const p = ort.InferenceSession.create(fileUrl, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    })
      .then((session) => {
        sessionCache.set(cacheKey, session);
        loadingPromises.delete(cacheKey);
        return session;
      })
      .catch((err) => {
        loadingPromises.delete(cacheKey);
        throw new Error(`Failed to load ${model.title}: ${err.message || err}`);
      });
    loadingPromises.set(cacheKey, p);
    return p;
  }

  function getSourceDims(source) {
    if (source instanceof HTMLVideoElement) {
      return { w: source.videoWidth, h: source.videoHeight };
    }
    if (source instanceof HTMLCanvasElement) {
      return { w: source.width, h: source.height };
    }
    return { w: source.naturalWidth || source.width, h: source.naturalHeight || source.height };
  }

  // Reuse an offscreen canvas for fast letterbox preprocessing
  let prepCanvas = null;
  let prepCtx = null;

  function prepareFrame(source, size) {
    const { w, h } = getSourceDims(source);
    if (!w || !h) {
      throw new Error("Input image or camera frame has zero dimensions.");
    }
    const scale = Math.min(size / w, size / h);
    const dw = Math.max(1, Math.round(w * scale));
    const dh = Math.max(1, Math.round(h * scale));
    const left = Math.floor((size - dw) / 2);
    const top = Math.floor((size - dh) / 2);

    if (!prepCanvas || prepCanvas.width !== size) {
      prepCanvas = document.createElement("canvas");
      prepCanvas.width = size;
      prepCanvas.height = size;
      prepCtx = prepCanvas.getContext("2d", { willReadFrequently: true });
    }

    prepCtx.fillStyle = "rgb(114,114,114)";
    prepCtx.fillRect(0, 0, size, size);
    prepCtx.drawImage(source, left, top, dw, dh);

    const rgba = prepCtx.getImageData(0, 0, size, size).data;
    const plane = size * size;
    const rgb = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      rgb[i] = rgba[4 * i] / 255;
      rgb[plane + i] = rgba[4 * i + 1] / 255;
      rgb[2 * plane + i] = rgba[4 * i + 2] / 255;
    }

    return {
      tensor: new ort.Tensor("float32", rgb, [1, 3, size, size]),
      left,
      top,
      sx: dw / w,
      sy: dh / h,
      w,
      h,
    };
  }

  function iou(a, b) {
    const x1 = Math.max(a.left, b.left);
    const y1 = Math.max(a.top, b.top);
    const x2 = Math.min(a.right, b.right);
    const y2 = Math.min(a.bottom, b.bottom);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const areaA = (a.right - a.left) * (a.bottom - a.top);
    const areaB = (b.right - b.left) * (b.bottom - b.top);
    return inter / (areaA + areaB - inter || 1);
  }

  function decodeRawCandidates(output, model, frame, minFloor = 0.05) {
    const [batch, channels, count] = output.dims;
    if (output.dims.length !== 3 || batch !== 1 || channels !== 4 + model.labels.length) {
      throw new Error(
        `Unexpected ONNX output shape [${output.dims.join(", ")}] for ${model.title} (expected [1, ${4 + model.labels.length}, N]).`
      );
    }
    const data = output.data;
    const candidates = [];
    const clamp = (v, max) => Math.max(0, Math.min(v, max));

    for (let i = 0; i < count; i++) {
      let bestCls = 0;
      let bestScore = data[4 * count + i];
      for (let c = 1; c < model.labels.length; c++) {
        const s = data[(4 + c) * count + i];
        if (s > bestScore) {
          bestScore = s;
          bestCls = c;
        }
      }
      if (!(bestScore >= minFloor)) continue;

      const cx = data[i];
      const cy = data[count + i];
      const bw = data[2 * count + i];
      const bh = data[3 * count + i];

      const left = clamp((cx - bw / 2 - frame.left) / frame.sx, frame.w);
      const right = clamp((cx + bw / 2 - frame.left) / frame.sx, frame.w);
      const top = clamp((cy - bh / 2 - frame.top) / frame.sy, frame.h);
      const bottom = clamp((cy + bh / 2 - frame.top) / frame.sy, frame.h);

      if (right - left > 1 && bottom - top > 1) {
        candidates.push({
          left: Math.round(left),
          top: Math.round(top),
          right: Math.round(right),
          bottom: Math.round(bottom),
          cls: bestCls,
          score: Number(bestScore.toFixed(4)),
          label: model.labels[bestCls],
          model_id: model.id,
          model_title: model.title,
        });
      }
    }
    return candidates;
  }

  function applyThresholdAndNms(
    rawCandidates,
    confidenceThreshold,
    iouThreshold = 0.45,
    crossModelNms = false,
    crossIouThreshold = 0.5
  ) {
    const filtered = rawCandidates
      .filter((c) => c.score >= confidenceThreshold)
      .sort((a, b) => b.score - a.score);

    const kept = [];
    for (const box of filtered) {
      const overlapsSame = kept.some(
        (other) =>
          other.model_id === box.model_id &&
          other.cls === box.cls &&
          iou(other, box) > iouThreshold
      );
      if (overlapsSame) continue;

      if (crossModelNms) {
        const overlapsCross = kept.some(
          (other) =>
            other.model_id !== box.model_id &&
            iou(other, box) > crossIouThreshold
        );
        if (overlapsCross) continue;
      }

      kept.push(box);
      if (kept.length >= 300) break;
    }
    return kept;
  }

  function countByClass(boxes) {
    const counts = {};
    for (const b of boxes) {
      counts[b.label] = (counts[b.label] || 0) + 1;
    }
    return counts;
  }

  async function runSingleModel(source, model, confidenceThreshold, onStatus, useCamera = false) {
    const session = await getSession(model, onStatus, useCamera);
    const inputSize = useCamera && model.cam_size ? model.cam_size : model.size || 640;
    const frame = prepareFrame(source, inputSize);
    let results = null;
    let inferenceTimeMs = 0;
    try {
      const t0 = performance.now();
      results = await session.run({ [session.inputNames[0]]: frame.tensor });
      inferenceTimeMs = Number((performance.now() - t0).toFixed(2));
      const outTensor = results[session.outputNames[0]];
      const rawCandidates = decodeRawCandidates(outTensor, model, frame, 0.05);
      const boxes = applyThresholdAndNms(rawCandidates, confidenceThreshold);
      return {
        boxes,
        rawCandidates,
        classCounts: countByClass(boxes),
        inferenceTimeMs,
        width: frame.w,
        height: frame.h,
      };
    } finally {
      if (frame?.tensor?.dispose) frame.tensor.dispose();
      if (results) {
        Object.values(results).forEach((t) => t?.dispose && t.dispose());
      }
    }
  }

  async function runModels(source, models, confidenceThreshold, onStatus, options = {}) {
    const useCamera = Boolean(options.useCamera);
    const crossModelNms = options.crossModelNms !== undefined ? Boolean(options.crossModelNms) : models.length > 1;
    const crossIou = options.crossIouThreshold || 0.42;
    let totalMs = 0;
    const allRaw = [];
    let width = 0;
    let height = 0;

    for (const model of models) {
      const res = await runSingleModel(source, model, confidenceThreshold, onStatus, useCamera);
      totalMs += res.inferenceTimeMs;
      width = res.width;
      height = res.height;
      allRaw.push(...res.rawCandidates);
    }

    const boxes = applyThresholdAndNms(allRaw, confidenceThreshold, 0.45, crossModelNms && models.length > 1, crossIou);
    return {
      boxes,
      rawCandidates: allRaw,
      classCounts: countByClass(boxes),
      inferenceTimeMs: Number(totalMs.toFixed(2)),
      width,
      height,
    };
  }

  function drawDetections(canvas, source, boxes, drawSource = true) {
    const { w, h } = getSourceDims(source);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    if (drawSource) {
      ctx.drawImage(source, 0, 0, w, h);
    }

    const scaleFactor = Math.max(1, Math.min(w, h) / 480);
    const lineW = Math.max(2, Math.round(2.5 * scaleFactor));
    const fontSize = Math.max(13, Math.round(14 * scaleFactor));
    ctx.font = `600 ${fontSize}px Inter, system-ui, sans-serif`;
    ctx.textBaseline = "top";

    for (const box of boxes) {
      const color = getColorForLabel(box.label);
      const bw = box.right - box.left;
      const bh = box.bottom - box.top;

      // Bounding box stroke + subtle translucent fill
      ctx.save();
      ctx.fillStyle = color + "22";
      ctx.fillRect(box.left, box.top, bw, bh);
      ctx.strokeStyle = color;
      ctx.lineWidth = lineW;
      ctx.strokeRect(box.left, box.top, bw, bh);

      // Label pill
      const pct = (box.score * 100).toFixed(1) + "%";
      const text = `${box.label} ${pct}`;
      const padX = Math.round(6 * scaleFactor);
      const padY = Math.round(3 * scaleFactor);
      const textW = ctx.measureText(text).width;
      const pillW = textW + padX * 2;
      const pillH = fontSize + padY * 2;
      const pillX = Math.min(box.left, Math.max(0, w - pillW));
      const pillY = box.top >= pillH + 2 ? box.top - pillH - 2 : box.top + 2;

      ctx.fillStyle = color;
      ctx.fillRect(pillX, pillY, pillW, pillH);
      ctx.fillStyle = "#090d16";
      ctx.fillText(text, pillX + padX, pillY + padY);
      ctx.restore();
    }
  }

  function createThumbnail(sourceCanvas, maxDim = 340) {
    try {
      const w = sourceCanvas.width;
      const h = sourceCanvas.height;
      if (!w || !h) return null;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const c = document.createElement("canvas");
      c.width = tw;
      c.height = th;
      c.getContext("2d").drawImage(sourceCanvas, 0, 0, tw, th);
      return c.toDataURL("image/jpeg", 0.72);
    } catch {
      return null;
    }
  }

  return {
    runModels,
    applyThresholdAndNms,
    countByClass,
    drawDetections,
    createThumbnail,
    getColorForLabel,
    iou,
  };
})();
