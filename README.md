<p align="center">
  <img src="https://raw.githubusercontent.com/Shardul270106/ReadyRoute/main/public/favicon.svg" width="56" height="56" alt="ReadyRoute heart-pulse favicon" />
</p>

# ReadyRoute Backend

Node.js and Express API for the ReadyRoute Mumbai 108 emergency-response demonstration. The service coordinates simulated public reports, rule-based priority, ambulance assignment, hospital pre-alerts, tracking, and admin workflows.

> **Demo and safety notice:** This is a simulated prototype, not a live emergency-dispatch system. Hospital capacity, fleet movement, and operational outcomes are synthetic. In a real emergency in India, call 108.

## Architecture

```mermaid
flowchart LR
  CLIENT["React/Vite frontend on Vercel"] -->|REST over HTTPS| API["Express API and workflow state"]
  CLIENT -->|Staff Socket.IO| API
  TRACK["Public tracker with scoped token"] -->|REST and /public-tracking socket| API
  API --> AUTH["JWT demo auth and role checks"]
  API --> RULES["Triage, matching, dispatch, pre-alert, audit"]
  RULES --> DATA["Mumbai fleet, hazard, and capacity demo data"]
  API --> MONGO["MongoDB via Mongoose, optional"]
  API --> ROUTE["OSRM by default; GraphHopper optional"]
  API --> GROQ["Groq advisory, optional and read-only"]
  IMPORT["Facility CSV/KML importer or fallback snapshot"] --> API
```

The current implementation is a single Express process. HTTP routes, workflow orchestration, Socket.IO, Mongo persistence, and demo automation are wired in `src/server.js`. Domain and geospatial helpers live in `src/mumbaiData.js`; Mongoose collections are declared in `src/models.js`; facility parsing and provenance are handled by `src/facilityImporter.js`.

## Technology

- Node.js and Express 5 for the HTTP API and runtime.
- MongoDB and Mongoose for optional persistence.
- Socket.IO for authenticated staff events and token-scoped public tracking.
- JSON Web Tokens for demo staff sessions; CORS and dotenv for API configuration.
- OSRM by default, optional GraphHopper, and optional Groq advisory text.
- Deterministic JavaScript rules remain authoritative for priority and dispatch constraints.

## Main workflows

1. The public portal submits an SOS with a client report ID. The API applies deterministic triage rules and creates a token-scoped tracking record.
2. The matching flow filters by simulated capability and capacity, then ranks candidates using road ETA when the routing provider is available.
3. The API offers a simulated ambulance assignment. Crew acknowledgement is required before simulated movement; timeout can advance to another eligible unit.
4. The receiving hospital gets a simulated pre-alert and soft bed reservation. Decline, timeout, arrival, and handover update demo status history.
5. Authenticated staff portals receive Socket.IO updates. The public tracker receives only the approved token-scoped tracking view and can fall back to REST polling.

Rules determine priority and dispatch constraints. Optional Groq output is an operational advisory only: it cannot lower rule priority or perform dispatch.

## Repository structure

```text
src/
  server.js                         Express routes, workflow state, auth, sockets, automation
  models.js                         Mongoose models
  mumbaiData.js                     Demo fleet, hazards, matching and geospatial helpers
  facilityImporter.js               CSV/KML parsing, classification, provenance, fallback
  data/demo-capacity-dataset.json   Synthetic facility capacity fixtures
  data/facility-reference-fallback.json  Bundled unverified, contact-redacted registry
test/
  run-tests.js                      Backend test runner
.env.example                        Local configuration template
.env.render.example                 Render configuration template
```

## API overview

All HTTP routes are under `/api`. Public routes do not require staff authentication. Staff routes require a bearer JWT from `/api/auth/demo` and enforce role checks.

| Area | Implemented routes |
| --- | --- |
| Health and public data | `GET /api/health`, `GET /api/public/bootstrap`, `GET /api/public/hospitals` |
| Public report and tracking | `POST /api/public/emergencies`, `GET /api/public/emergencies/:id?token=...`, `POST /api/public/emergencies/:id/standdown`, `POST /api/public/sms` |
| Demo authentication | `POST /api/auth/demo` |
| Staff snapshot | `GET /api/staff/snapshot` |
| Command | `POST /api/command/emergencies`, `GET /api/command/emergencies/:id/candidates`, `POST /api/command/emergencies/:id/priority`, `POST /api/command/emergencies/:id/mci`, `PATCH /api/command/emergencies/:id/triage-tags`, `POST /api/command/hazards/:id/toggle`, `POST /api/command/emergencies/:id/dispatch`, `POST /api/command/emergencies/:id/redirect`, `POST /api/command/emergencies/:id/override`, `POST /api/command/emergencies/:id/close`, `POST /api/command/emergencies/:id/advisory` |
| Crew | `GET /api/crew/assignment`, `POST /api/crew/assignments/:id/respond`, `POST /api/crew/emergencies/:id/status`, `POST /api/crew/emergencies/:id/prealert-update`, `PATCH /api/crew/location` |
| Hospital | `GET /api/hospital/overview`, `POST /api/hospital/prealerts/:id/respond`, `PATCH /api/hospital/beds/:id`, `POST /api/hospital/prealerts/:id/arrival`, `POST /api/hospital/prealerts/:id/bed-assignment` |
| Admin | `GET /api/admin/overview`, `GET /api/admin/facilities`, `POST /api/admin/seed-examples`, `POST /api/admin/reset` |

Example health check:

```bash
curl https://readyroute-be.onrender.com/api/health
```

## Realtime events

The default Socket.IO namespace requires a staff JWT and places clients into role-scoped rooms. Current staff events include `state:tick`, `state:updated`, `emergency:created`, `assignment:offered`, `hospital:prealert`, `beds:updated`, `gps:updated`, and `audit:updated`.

Public tracking uses the `/public-tracking` namespace. A client subscribes with an emergency ID and tracking token; the server checks the token before joining an emergency room and emitting `public:tracking` updates.

## Data and persistence

The service maintains process-local workflow state and can persist implemented records to MongoDB when `MONGODB_URI` is configured. Mongoose models are `Hospital`, `Ambulance`, `Emergency`, `DispatchAssignment`, `HospitalPreAlert`, `EmergencyStatusHistory`, and `AuditLog`. Without a working MongoDB connection, the API stays usable in an in-memory demo mode; in-memory changes reset when the process restarts.

The demo is single-process. It does not provide cluster-safe capacity transactions or durable multi-instance coordination.

### Facility registry

`FACILITY_DATA_DIR` may point to a folder containing all five expected source files:

- `8d1c157e-9cee-4bae-a434-f1e6319edf32.csv`
- `23d3867f-3604-4b8b-b3b0-7c9770777f18.kml`
- `3866f702-d906-412c-91fe-25c03c7dcd4b.kml`
- `5bf84c1c-6eea-4cdc-be35-b4755fafc9a3.kml`
- `97f76956-9460-44d6-9264-fffa2bd9dbd2.kml`

When source files are missing, the importer uses `src/data/facility-reference-fallback.json`; the startup warning identifies it as contact-redacted and unverified. `demo-capacity-dataset.json` contains synthetic capacity fixtures, not a live hospital feed.

## Local setup

Requirements: Node.js and npm.

```bash
npm ci
```

Copy `.env.example` to `.env`, then set a random `JWT_SECRET` with at least 32 characters. Set `MONGODB_URI` if Mongo persistence is wanted; leaving it blank runs the in-memory demo. Set `CLIENT_ORIGIN=http://localhost:5173` when the local frontend runs on Vite.

Start the API:

```bash
npm run dev
```

`npm start` runs the production start command. The local port defaults to `4000`; the hosting platform supplies `PORT` in deployment.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `JWT_SECRET` | Yes | Signs demo staff tokens. Must be at least 32 characters. |
| `CLIENT_ORIGIN` | Required in production | One exact allowed frontend origin, without a trailing slash. Defaults to `http://localhost:5173` locally. |
| `MONGODB_URI` | No | Enables MongoDB persistence; blank or unavailable falls back to in-memory mode. |
| `PORT` | No | HTTP listen port; defaults to `4000` locally. Render supplies this value. |
| `FACILITY_DATA_DIR` | No | Directory containing the CSV and four KML registry source files. |
| `DEMO_AUTOPILOT` | No | Set to `false` to disable automatic demo progression and auto-accept behavior. |
| `SEED_EXAMPLES` | No | Set to `false` to skip example emergency seeding at startup. |
| `OSRM_BASE_URL` | No | OSRM endpoint; defaults to the public OSRM router. |
| `GRAPHHOPPER_API_KEY` | No | Enables the optional GraphHopper route adapter. |
| `GROQ_API_KEY` | No | Enables optional, server-side operational advisory text. |
| `GROQ_MODEL` | No | Optional model name; defaults to `openai/gpt-oss-20b`. |

Keep `.env` and all secret values out of Git and frontend configuration. The sample `DEMO_MODE` variable is retained for compatibility but is not read by the current server; use `DEMO_AUTOPILOT` and `SEED_EXAMPLES` for the implemented controls.

## Render deployment

For the backend repository, use the repository root as the service root, `npm install` (or `npm ci`) as the build command, and `npm start` as the start command. Configure `JWT_SECRET`, `CLIENT_ORIGIN`, and `MONGODB_URI` in Render Environment. Do not hard-code `PORT` on Render.

Set `CLIENT_ORIGIN` to the exact Vercel origin (for example, `https://ready-route-teal.vercel.app`). The current server accepts one origin at a time; use the local origin only when developing against that backend. Set `VITE_API_URL=https://readyroute-be.onrender.com` in the Vercel frontend project.

`GET /api/health` reports whether the process is alive, its storage mode, routing provider, and facility data summary.

## Tests

```bash
npm test
```

## Operational boundaries

- No live 108/CAD dispatch, hospital HIS/capacity feed, real SMS gateway, or hospital-owned reservation API is connected.
- Fleet movement, capacity, demo pre-alert acceptance, seed cases, and most admin analytics are simulated.
- If routing providers are unavailable, the API returns labelled simulated estimates.
- The optional Groq advisory has no authority to lower rule priority or change dispatch state.
- Facility reference data is user-supplied and unverified; contact fields are redacted.
- The app is not clinically validated and must not be used to direct real emergency care.

## Related repository

- [ReadyRoute frontend](https://github.com/Shardul270106/ReadyRoute)
