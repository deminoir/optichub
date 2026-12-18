# OpticHub — Three-Model YOLO11 Object Detection Platform

OpticHub is a full-stack Node.js + ONNX Runtime Web object detection web application integrating three independently trained **YOLO11n** models:

- **M1 — Screwdriver Detector** (`0: screwdriver`)
- **M2 — Shirt Detector** (`0: shirt`)
- **M3 — Shorts Detector** (`0: Shorts`)

## Architecture

- **Frontend:** Responsive HTML5/CSS3/JS with HTML5 Canvas bounding-box rendering, Chart.js analytics, jsPDF/CSV report generation, and browser-side inference powered by **Microsoft ONNX Runtime Web (WASM)** (`640 × 640` FP32 for static uploads, `416 × 416` FP32 for live camera).
- **Backend:** Node.js + Express (`server.js` locally; Vercel serverless `api/index.js` in production) with JWT authentication, bcrypt password hashing, and Role-Based Access Control (`admin` / `user`).
- **Database:** Persistent **Supabase (PostgreSQL)** storing `users`, `detections`, and `feedback` tables (see `schema.sql`).

## Local Setup & Execution

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure environment variables:**
   Copy `.env.example` to `.env` and fill in your Supabase credentials and a random `JWT_SECRET`:
   ```env
   SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=YOUR_SUPABASE_SERVICE_ROLE_KEY
   JWT_SECRET=your_random_32_plus_char_secret
   PORT=3000
   ```
3. **Initialize database schema:**
   Open your Supabase project → **SQL Editor** → paste and run `schema.sql`.
4. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:3000`. The first registered account is automatically assigned the `admin` role.

## Vercel Deployment

1. Push this directory to a GitHub repository (do **not** commit `.env`).
2. Import the repository in Vercel (**Framework Preset:** Other, **Root Directory:** `./`, **Output Directory:** `public`).
3. Add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `JWT_SECRET` under **Project Settings → Environment Variables**.
4. Deploy and verify `/api/health`, `/api/models`, sign-in, and all three ONNX models on the live HTTPS domain.
