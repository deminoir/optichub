"use strict";

require("dotenv").config();

const express = require("express");
const path = require("node:path");
const apiApp = require("./api/index");

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Serve static frontend, ONNX Runtime Web WASM assets, models, and evaluation plots
app.use(
  express.static(path.join(__dirname, "public"), {
    setHeaders(res, filePath) {
      if (filePath.endsWith(".wasm")) {
        res.setHeader("Content-Type", "application/wasm");
      }
      if (filePath.endsWith(".mjs")) {
        res.setHeader("Content-Type", "application/javascript");
      }
    },
  })
);

// Mount all /api/* routes from api/index.js
app.use(apiApp);

// SPA fallback
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`OpticHub running locally at http://localhost:${PORT}`);
});
