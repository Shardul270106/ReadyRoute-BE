require('dotenv').config()

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const express = require('express')
const cors = require('cors')
const jwt = require('jsonwebtoken')
const mongoose = require('mongoose')
const { Server } = require('socket.io')
const models = require('./models')
const { loadFacilityData } = require('./facilityImporter')
const {
  MUMBAI_FLEET,
  INITIAL_HAZARDS,
  haversineKm,
  evaluateRouteHazards,
  zoneForLocation,
  requiredUnitForEmergency,
  rankHospitalsForEmergency,
  distributeMciPatients,
  parseIncomingSms,
  generateSimulatedHistory,
} = require('./mumbaiData')
const capacityDataset = require('./data/demo-capacity-dataset.json')

const facilityData = loadFacilityData()
const registry = facilityData.allFacilities
const facilitySummary = facilityData.summary

const PORT = Number(process.env.PORT || 4000)
const JWT_SECRET = process.env.JWT_SECRET
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters. Configure it in Backend/.env.')
}
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173'
const app = express()
app.use(cors({ origin: CLIENT_ORIGIN, credentials: true }))
app.use(express.json({ limit: '64kb' }))
const httpServer = require('node:http').createServer(app)
const io = new Server(httpServer, { cors: { origin: CLIENT_ORIGIN, methods: ['GET', 'POST', 'PATCH'] } })
const publicTracking = io.of('/public-tracking')

const now = () => new Date().toISOString()
const makeId = (prefix) => prefix + '-' + crypto.randomBytes(3).toString('hex').toUpperCase()
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex')
const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min
const emptyDemoUnit = (status = 'ACCEPTING') => ({ capacity: 0, available: 0, occupied: 0, reserved: 0, status })
let databaseMode = 'memory-demo'

function buildInitialHospitals() {
  const list = facilityData.emergencyHospitals
    .filter((item) => item.lat && item.lng && item.eligibleForEmergencyDispatch)
    .map((item, index) => {
      const isMajor = item.facilityCategory === 'MAJOR_HOSPITAL'
      const level = isMajor ? 'Level 1' : item.facilityCategory === 'PERIPHERAL_HOSPITAL' ? 'Level 2' : 'Level 3'
      const capabilities = isMajor
        ? ['Emergency', 'Trauma', 'ICU', 'Burns', 'Cardiac']
        : index % 2 === 0
          ? ['Emergency', 'Trauma', 'ICU']
          : ['Emergency', 'Trauma']
      return {
        ...item,
        level,
        capabilities,
        capabilitiesProvenance: 'SIMULATED',
        acceptance: 'ACCEPTING',
        units: {
          emergency: emptyDemoUnit('ACCEPTING'),
          trauma: emptyDemoUnit(capabilities.includes('Trauma') ? 'ACCEPTING' : 'DIVERTING'),
          icu: emptyDemoUnit('ACCEPTING'),
          burns: isMajor ? { capacity: 6, available: 2 + (index % 3), occupied: 3, reserved: 0, status: 'ACCEPTING' } : emptyDemoUnit('DIVERTING'),
          cardiac: isMajor ? { capacity: 5, available: 1 + (index % 2), occupied: 3, reserved: 0, status: index % 2 === 0 ? 'ACCEPTING' : 'LIMITED' } : emptyDemoUnit('DIVERTING'),
        },
        unitsUpdatedAt: now(),
        unitsProvenance: 'SIMULATED',
      }
    })

  for (const row of capacityDataset) {
    const hospital = list.find((item) => item.hospitalId === row.hospitalId)
    if (!hospital) continue
    hospital.units[row.unit] = {
      capacity: row.capacity,
      available: row.available,
      occupied: Math.max(0, row.capacity - row.available),
      reserved: 0,
      status: row.status || (row.available > 0 ? 'ACCEPTING' : 'DIVERTING'),
    }
    hospital.seedSourceUpdatedAt = row.updatedAt
    hospital.unitsUpdatedAt = row.updatedAt
    hospital.unitsProvenance = row.provenance
    hospital.feedId = row.datasetId
    if (row.unit === 'trauma' && row.status === 'DIVERTING') {
      hospital.acceptance = 'LIMITED'
    }
  }
  return list
}

function buildInitialFleet() {
  return MUMBAI_FLEET.map((unit) => ({
    unitCode: unit.unitCode,
    serviceLevel: unit.serviceLevel,
    hub: unit.hub,
    status: unit.status,
    location: { lat: unit.lat, lng: unit.lng },
    locationUpdatedAt: now(),
    locationProvenance: 'SIMULATED',
    activeAssignmentId: null,
    route: [],
    progress: 0,
  }))
}

const initialHospitals = buildInitialHospitals()
const simulatedHistory = generateSimulatedHistory(initialHospitals)

const state = {
  hospitals: initialHospitals,
  allFacilities: registry,
  facilitySummary,
  ambulances: buildInitialFleet(),
  hazards: INITIAL_HAZARDS.map((h) => ({ ...h })),
  emergencies: [],
  assignments: [],
  preAlerts: [],
  statusHistory: [],
  auditLogs: [],
  aiOversight: { suggestions: 0, agreedWithRules: 0, raisedPriority: 0, changedByDispatcher: 0 },
}

function priorityFor(report) {
  const breathing = String(report.breathing || '').toUpperCase()
  const heavyBleeding = String(report.heavyBleeding || '').toUpperCase()
  const responsiveness = String(report.responsiveness || '').toLowerCase()
  const incident = String(report.incidentType || '').toUpperCase()
  const symptoms = (report.symptoms || []).map((item) => String(item).toLowerCase())

  const redFlags = []
  if (breathing === 'NO' || symptoms.some((s) => /not breathing/.test(s))) redFlags.push('Not breathing')
  if (/not responding|unresponsive|no/.test(responsiveness) && responsiveness !== 'not sure') redFlags.push('Not responding')
  if (heavyBleeding === 'YES' || symptoms.some((s) => /heavy bleeding/.test(s))) redFlags.push('Heavy bleeding')

  const count = Number(report.patientCount) || 1
  const massCasualty = count >= 5

  if (redFlags.length > 0) {
    return {
      level: 'P1',
      label: 'Critical',
      basis: 'RED_FLAG_RULES',
      lockedCritical: true,
      redFlags,
      massCasualty,
      reason: 'Red flag: ' + redFlags.join(', '),
    }
  }
  if (massCasualty || count >= 3 || ['CHEST_PAIN', 'BURN', 'PREGNANCY_EMERGENCY', 'BREATHING_DIFFICULTY'].includes(incident) || responsiveness.includes('not sure') || breathing === 'NOT_SURE') {
    return {
      level: 'P2',
      label: massCasualty ? 'Serious · MCI' : 'Serious',
      basis: 'DEMO_RULES',
      lockedCritical: false,
      redFlags: [],
      massCasualty,
      reason: massCasualty ? 'Patient count >= 5 triggered mass-casualty review.' : 'Requires urgent priority review.',
    }
  }
  if (incident === 'MEDICAL_ILLNESS') {
    return { level: 'P4', label: 'Minor', basis: 'DEMO_RULES', lockedCritical: false, redFlags: [], massCasualty, reason: 'Stable non-trauma illness.' }
  }
  return { level: 'P3', label: 'Urgent', basis: 'DEMO_RULES', lockedCritical: false, redFlags: [], massCasualty, reason: 'Queued for coordinated response.' }
}

async function persist(Model, key, record) {
  if (databaseMode !== 'mongodb' || !record || !record[key]) return
  try {
    await Model.updateOne({ [key]: record[key] }, { $set: record }, { upsert: true, runValidators: false })
  } catch (error) {
    console.error('Demo persistence warning (' + Model.modelName + '):', error.message)
  }
}

function recordsWithoutMongoMetadata(records) {
  return records.map(({ _id, __v, ...record }) => record)
}

function mergePersistedRecords(current, persisted, currentKey, persistedKey = currentKey) {
  const persistedByKey = new Map(persisted.map((record) => [record[persistedKey], record]))
  const merged = current.map((record) => {
    const saved = persistedByKey.get(record[currentKey])
    if (!saved) return record
    persistedByKey.delete(record[currentKey])
    return { ...record, ...saved }
  })
  return merged.concat([...persistedByKey.values()])
}

async function restorePersistedState() {
  const [
    hospitals,
    ambulances,
    emergencies,
    assignments,
    preAlerts,
    statusHistory,
    auditLogs,
  ] = await Promise.all([
    models.Hospital.find().lean(),
    models.Ambulance.find().lean(),
    models.Emergency.find().lean(),
    models.DispatchAssignment.find().lean(),
    models.HospitalPreAlert.find().lean(),
    models.EmergencyStatusHistory.find().sort({ occurredAt: -1 }).lean(),
    models.AuditLog.find().sort({ occurredAt: -1 }).limit(2000).lean(),
  ])

  const savedHospitals = recordsWithoutMongoMetadata(hospitals)
  const savedAmbulances = recordsWithoutMongoMetadata(ambulances)
  state.hospitals = mergePersistedRecords(state.hospitals, savedHospitals, 'hospitalId', 'sourceId')
  state.ambulances = mergePersistedRecords(state.ambulances, savedAmbulances, 'unitCode')
  state.emergencies = recordsWithoutMongoMetadata(emergencies).sort((a, b) => String(b.updatedAt || b.reportedAt || '').localeCompare(String(a.updatedAt || a.reportedAt || '')))
  state.assignments = recordsWithoutMongoMetadata(assignments)
  state.preAlerts = recordsWithoutMongoMetadata(preAlerts)
  state.statusHistory = recordsWithoutMongoMetadata(statusHistory)
  state.auditLogs = recordsWithoutMongoMetadata(auditLogs)

  const knownHospitalIds = new Set(savedHospitals.map((hospital) => hospital.sourceId))
  const knownUnitCodes = new Set(savedAmbulances.map((unit) => unit.unitCode))
  await Promise.all([
    ...state.hospitals.filter((hospital) => !knownHospitalIds.has(hospital.hospitalId)).map(persistHospital),
    ...state.ambulances.filter((unit) => !knownUnitCodes.has(unit.unitCode)).map((unit) => persist(models.Ambulance, 'unitCode', unit)),
  ])
}

async function persistHospital(hospital) {
  await persist(models.Hospital, 'sourceId', {
    sourceId: hospital.hospitalId,
    name: hospital.name,
    ward: hospital.ward,
    type: hospital.type,
    facilityCategory: hospital.facilityCategory,
    eligibleForEmergencyDispatch: Boolean(hospital.eligibleForEmergencyDispatch),
    address: hospital.address,
    listedTotalBeds: hospital.listedTotalBeds,
    location: Number.isFinite(hospital.lat) && Number.isFinite(hospital.lng)
      ? { type: 'Point', coordinates: [hospital.lng, hospital.lat] }
      : null,
    locationSource: hospital.locationSource || null,
    sourceReference: hospital.sourceReference || null,
    capabilities: hospital.capabilities,
    capabilitiesProvenance: hospital.capabilitiesProvenance,
    acceptance: hospital.acceptance,
    units: hospital.units,
    unitsUpdatedAt: hospital.unitsUpdatedAt,
    seedSourceUpdatedAt: hospital.seedSourceUpdatedAt || null,
    provenance: 'SIMULATED',
    sourceVerification: hospital.verification,
  })
}

function statusEvent(emergency, toStatus, actorType, actorId, reason) {
  const event = {
    eventId: makeId('EVT'),
    emergencyId: emergency.emergencyId,
    fromStatus: emergency.status,
    toStatus,
    actorType,
    actorId: actorId || null,
    reason: reason || '',
    occurredAt: now(),
    provenance: 'SIMULATED',
  }
  emergency.status = toStatus
  emergency.updatedAt = event.occurredAt
  state.statusHistory.unshift(event)
  void persist(models.EmergencyStatusHistory, 'eventId', event)
  void persist(models.Emergency, 'emergencyId', emergency)
  return event
}

function classifyAuditCategory(action) {
  if (/AUTOPILOT|AUTOMATIC|AGENT|AI_|GEOFENCE|FALLBACK|ESCALAT|REDIRECT/.test(action)) {
    return /ESCALAT|REDIRECT|FALLBACK|DECLINED|TIMEOUT|EXHAUSTED/.test(action) ? 'ESCALATIONS' : 'AGENTS'
  }
  return 'PEOPLE'
}

function audit(action, actor, target, reason) {
  const entry = {
    auditId: makeId('AUD'),
    action,
    category: classifyAuditCategory(action),
    actorId: actor && actor.userId ? actor.userId : 'SYSTEM',
    actorRole: actor && actor.role ? actor.role : 'SYSTEM',
    targetId: target,
    reason: reason || '',
    occurredAt: now(),
    provenance: 'SIMULATED',
  }
  state.auditLogs.unshift(entry)
  void persist(models.AuditLog, 'auditId', entry)
  io.to('admins').emit('audit:updated', entry)
  return entry
}

const distance = haversineKm

function publicView(emergency) {
  const activeAssignments = state.assignments.filter(
    (item) => item.emergencyId === emergency.emergencyId && !['REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(item.decision),
  )
  const assignment = state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId) || activeAssignments[0]
  const unit = assignment && state.ambulances.find((item) => item.unitCode === assignment.unitCode)
  const hospital = emergency.hospitalId && state.hospitals.find((item) => item.hospitalId === emergency.hospitalId)
  const preAlert = state.preAlerts.find(
    (item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status),
  )
  return {
    emergencyId: emergency.emergencyId,
    incidentType: emergency.incidentType,
    patientCount: emergency.patientCount,
    location: emergency.location,
    locationLabel: emergency.locationLabel,
    status: emergency.status,
    priority: emergency.priority,
    channel: emergency.channel || 'APP',
    mergedCount: (emergency.mergedReports || []).length,
    reportedAt: emergency.reportedAt,
    updatedAt: emergency.updatedAt,
    ambulance: unit
      ? {
        location: unit.location,
        etaMinutes: Math.max(1, Math.ceil(assignment.etaMinutes)),
        etaRange: assignment.etaRange || [Math.max(1, Math.ceil(assignment.etaMinutes) - 1), Math.ceil(assignment.etaMinutes) + 2],
        route: assignment.route || [],
        routeSource: assignment.routeSource,
        hazards: assignment.hazards || [],
        locationUpdatedAt: unit.locationUpdatedAt,
        locationProvenance: unit.locationProvenance,
        locationAccuracyM: unit.locationAccuracyM || null,
        unitCode: unit.unitCode,
      }
      : null,
    assignedUnits: activeAssignments.map((a) => {
      const u = state.ambulances.find((x) => x.unitCode === a.unitCode)
      return { unitCode: a.unitCode, status: u?.status || a.decision, etaMinutes: a.etaMinutes, etaRange: a.etaRange, location: u?.location }
    }),
    hospital: hospital
      ? {
        hospitalId: hospital.hospitalId,
        name: hospital.name,
        ward: hospital.ward,
        readiness: preAlert ? preAlert.status : 'PENDING',
        softHold: Boolean(preAlert && ['ACCEPTED', 'AUTO_ACCEPTED'].includes(preAlert.status)),
        bedReservation: preAlert && preAlert.bedAssignment ? preAlert.bedAssignment : null,
        location: { lat: hospital.lat, lng: hospital.lng },
      }
      : null,
    redirectHistory: emergency.redirectHistory || [],
    hospitalSearchPending: Boolean(emergency.hospitalSearchPending),
    provenance: 'SIMULATED',
  }
}

function validPublicTrackingToken(emergency, token) {
  if (!emergency || typeof token !== 'string') return false
  const expected = crypto.createHmac('sha256', JWT_SECRET).update('public-tracking:' + emergency.clientReportId).digest('base64url')
  const suppliedBytes = Buffer.from(token)
  const expectedBytes = Buffer.from(expected)
  return suppliedBytes.length === expectedBytes.length && crypto.timingSafeEqual(suppliedBytes, expectedBytes)
}

function trackingTokenFor(emergency) {
  return crypto.createHmac('sha256', JWT_SECRET).update('public-tracking:' + emergency.clientReportId).digest('base64url')
}

function emitUpdate(emergency) {
  io.to('staff').emit('state:updated', { serverTime: now(), emergencyId: emergency && emergency.emergencyId })
  if (emergency) {
    io.to('emergency:' + emergency.emergencyId).emit('public:tracking', publicView(emergency))
    publicTracking.to('emergency:' + emergency.emergencyId).emit('public:tracking', publicView(emergency))
  }
}

function requireAuth(req, res, next) {
  const token = req.headers.authorization && req.headers.authorization.replace(/^Bearer\s+/i, '')
  if (!token) return res.status(401).json({ error: 'Sign in to the staff portal.' })
  try {
    req.user = jwt.verify(token, JWT_SECRET)
    return next()
  } catch {
    return res.status(401).json({ error: 'Your staff session has expired. Sign in again.' })
  }
}

function requireRole() {
  const roles = Array.from(arguments)
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: 'This action is not available for this staff role.' })
    return next()
  }
}

io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token
  if (!token) return next(new Error('Staff sign-in required'))
  try {
    socket.user = jwt.verify(token, JWT_SECRET)
    return next()
  } catch {
    return next(new Error('Staff session expired'))
  }
})

io.on('connection', (socket) => {
  const role = socket.user.role
  socket.join('staff')
  if (role === 'ADMIN') socket.join('admins')
  if (role === 'COMMAND') socket.join('command')
  if (role === 'CREW') {
    if (socket.user.userId === 'demo-crew') state.ambulances.forEach((unit) => socket.join('crew:' + unit.unitCode))
    else socket.join('crew:' + (socket.user.unitCode || 'ALS-1'))
  }
  if (role === 'HOSPITAL') {
    if (socket.user.userId === 'demo-hospital') state.hospitals.forEach((hospital) => socket.join('hospital:' + hospital.hospitalId))
    else socket.join('hospital:' + (socket.user.hospitalId || (state.hospitals.find((item) => item.lat) || {}).hospitalId))
  }
  socket.emit('connection:ready', { role, time: now() })
})

publicTracking.on('connection', (socket) => {
  socket.on('subscribe', (payload = {}, acknowledge) => {
    const reply = (result) => { if (typeof acknowledge === 'function') acknowledge(result) }
    const emergencyId = String(payload?.emergencyId || '')
    const emergency = state.emergencies.find((item) => item.emergencyId === emergencyId)
    if (!emergency || !validPublicTrackingToken(emergency, payload?.trackingToken)) {
      reply({ error: 'Tracking link is invalid or expired.' })
      return
    }
    socket.join('emergency:' + emergency.emergencyId)
    reply({ record: publicView(emergency) })
  })
})

app.get('/api/health', (_req, res) => res.json({
  ok: true,
  service: 'golden-hour-mumbai-108-api',
  city: 'Mumbai, India',
  emergencyLine: '108',
  storageMode: databaseMode,
  groqConfigured: Boolean(process.env.GROQ_API_KEY),
  groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
  routingConfigured: true,
  routingProvider: process.env.GRAPHHOPPER_API_KEY ? 'GRAPHHOPPER' : 'OSRM_PUBLIC_WITH_SIMULATED_FALLBACK',
  demoAutopilot: process.env.DEMO_AUTOPILOT !== 'false',
  capacityDatasetRecords: capacityDataset.length,
  activeHazards: state.hazards.filter((h) => h.active).length,
  facilitySummary,
  provenance: 'SIMULATED',
}))

app.get('/api/public/bootstrap', (_req, res) => res.json({
  city: 'Mumbai, India',
  emergencyLine: '108',
  fleet: state.ambulances.map(({ unitCode, serviceLevel, hub, status }) => ({ unitCode, serviceLevel, hub, status })),
  hospitals: state.hospitals.map(({ hospitalId, name, ward, level, acceptance, units }) => ({
    hospitalId,
    name,
    ward,
    level,
    acceptance,
    freeBeds: Object.values(units || {}).reduce((s, u) => s + Number(u.available || 0), 0),
  })),
  hazards: state.hazards,
  facilitySummary,
  provenance: 'SIMULATED',
}))

app.post('/api/auth/demo', (req, res) => {
  const role = String(req.body.role || '').toUpperCase()
  const validRoles = ['COMMAND', 'CREW', 'HOSPITAL', 'ADMIN']
  if (!validRoles.includes(role)) return res.status(422).json({ error: 'Choose a staff portal.' })
  const requestedUnit = req.body.unitCode && state.ambulances.find((a) => a.unitCode === req.body.unitCode)
  const requestedHospital = req.body.hospitalId && state.hospitals.find((h) => h.hospitalId === req.body.hospitalId)
  const user = {
    userId: 'demo-' + role.toLowerCase(),
    role,
    displayName: { COMMAND: '108 Command Operator', CREW: 'Mumbai 108 Crew', HOSPITAL: 'Mumbai ER Desk', ADMIN: 'Health Authority Admin' }[role],
    unitCode: requestedUnit ? requestedUnit.unitCode : 'ALS-1',
    hospitalId: requestedHospital ? requestedHospital.hospitalId : (state.hospitals.find((item) => item.lat) || {}).hospitalId,
  }
  const token = jwt.sign(user, JWT_SECRET, { expiresIn: '8h', issuer: 'golden-hour-demo' })
  audit('DEMO_STAFF_SESSION', user, user.userId)
  return res.json({ token, user, provenance: 'SIMULATED' })
})

app.get('/api/public/hospitals', (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase()
  const scope = String(req.query.scope || 'emergency').trim().toLowerCase()
  const pool = scope === 'all' ? state.allFacilities : state.hospitals
  const results = pool
    .filter((item) => !query || (item.name + ' ' + (item.ward || '') + ' ' + (item.address || '')).toLowerCase().includes(query))
    .slice(0, 60)
    .map(({ hospitalId, name, ward, type, facilityCategory, eligibleForEmergencyDispatch, address, lat, lng, coordinateStatus, locationSource, listedTotalBeds, verification, sourceReference }) => ({
      hospitalId,
      name,
      ward,
      type,
      facilityCategory,
      eligibleForEmergencyDispatch: Boolean(eligibleForEmergencyDispatch),
      address,
      lat,
      lng,
      coordinateStatus,
      locationSource,
      listedTotalBeds,
      verification,
      sourceReference,
      provenance: 'USER_SUPPLIED_REFERENCE',
    }))
  return res.json({
    hospitals: results,
    total: registry.length,
    emergencyEligible: state.hospitals.length,
    summary: facilitySummary,
    provenance: 'USER_SUPPLIED_REFERENCE',
  })
})

function buildTriageTags(count) {
  return Array.from({ length: Math.max(1, Math.min(26, count)) }, (_, index) => ({
    patientId: String.fromCharCode(65 + index),
    category: 'UNTAGGED',
    updatedAt: now(),
  }))
}

function buildAtmistSummary(emergency, routeMeta = {}) {
  return {
    ageSex: 'Age not recorded, sex not recorded',
    timeOfIncident: new Date(emergency.reportedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }),
    mechanism: emergency.incidentType.replaceAll('_', ' '),
    injuries: emergency.massCasualty ? `Mass casualty (${emergency.patientCount} patients)` : `${emergency.patientCount} patient(s) · ${emergency.incidentType.replaceAll('_', ' ')}`,
    signs: emergency.priority?.redFlags?.length ? emergency.priority.redFlags.join(', ') : (emergency.responsiveness || 'Assessed at intake'),
    treatment: emergency.crewTreatmentNote || 'En-route basic/advanced stabilization pending crew update',
    etaDeltaMinutes: routeMeta.etaDeltaMinutes || 0,
    floodWarning: routeMeta.hazards?.length ? routeMeta.hazards.map((h) => h.name).join(', ') : null,
  }
}

async function createOrMergeEmergency(intake, actor = { actorType: 'PUBLIC', actorId: 'PUBLIC_SOS' }) {
  const clientReportId = String(intake.clientReportId || makeId('REP') + '-' + Date.now()).trim()
  const existingByClient = state.emergencies.find((item) => item.clientReportId === clientReportId)
  if (existingByClient) {
    return { statusCode: 200, emergency: existingByClient, token: trackingTokenFor(existingByClient), merged: false, duplicateRetry: true }
  }

  const location = { lat: Number(intake.location.lat), lng: Number(intake.location.lng) }
  const patientCount = Math.max(1, Math.min(99, Number(intake.patientCount) || 1))

  // Duplicate crash merging within 450m and 10 minutes
  const duplicateTarget = !intake.allowSeparate && state.emergencies.find((item) =>
    !['HANDOVER_CONFIRMED', 'CLOSED', 'STOOD_DOWN'].includes(item.status)
    && Date.now() - new Date(item.reportedAt).getTime() <= 10 * 60 * 1000
    && distance(item.location, location) <= 0.45,
  )

  if (duplicateTarget) {
    duplicateTarget.mergedReports = [
      ...(duplicateTarget.mergedReports || []),
      {
        clientReportId,
        channel: intake.channel || 'APP',
        reportedAt: now(),
        patientCount,
        notes: intake.notes || '',
      },
    ]
    if (patientCount > duplicateTarget.patientCount) {
      duplicateTarget.patientCount = patientCount
      if (patientCount >= 5 && !duplicateTarget.massCasualty) {
        duplicateTarget.massCasualty = true
        duplicateTarget.triageTags = buildTriageTags(patientCount)
      }
    }
    duplicateTarget.updatedAt = now()
    await persist(models.Emergency, 'emergencyId', duplicateTarget)
    audit('DUPLICATE_SOS_MERGED', null, duplicateTarget.emergencyId, `${intake.channel || 'APP'} report merged into active case`)
    emitUpdate(duplicateTarget)
    return { statusCode: 200, emergency: duplicateTarget, token: trackingTokenFor(duplicateTarget), merged: true }
  }

  const priority = priorityFor(intake)
  const emergencyId = 'GH-MUM-' + crypto.randomBytes(3).toString('hex').toUpperCase()
  const token = crypto.createHmac('sha256', JWT_SECRET).update('public-tracking:' + clientReportId).digest('base64url')
  const emergency = {
    emergencyId,
    clientReportId,
    publicTokenHash: hashToken(token),
    incidentType: intake.incidentType || 'ROAD_ACCIDENT',
    patientCount,
    breathing: intake.breathing || 'YES',
    responsiveness: intake.responsiveness || 'Responsive',
    heavyBleeding: intake.heavyBleeding || 'NO',
    symptoms: intake.symptoms || [],
    notes: String(intake.notes || '').slice(0, 240),
    channel: intake.channel || 'APP',
    location,
    locationLabel: intake.locationLabel || `${zoneForLocation(location)} (${location.lat.toFixed(4)}, ${location.lng.toFixed(4)})`,
    locationSource: intake.locationSource || 'MAP_PIN',
    zone: zoneForLocation(location),
    priority,
    massCasualty: Boolean(priority.massCasualty),
    mciSuggested: Boolean(priority.massCasualty),
    mciActive: false,
    triageTags: priority.massCasualty ? buildTriageTags(patientCount) : [],
    mciAllocations: [],
    mergedReports: [],
    redirectHistory: [],
    hospitalIds: [],
    status: 'REPORTED',
    reportedAt: now(),
    updatedAt: now(),
    provenance: 'SIMULATED',
  }

  state.emergencies.unshift(emergency)
  const ev1 = { eventId: makeId('EVT'), emergencyId, fromStatus: null, toStatus: 'REPORTED', actorType: actor.actorType, actorId: actor.actorId, occurredAt: emergency.reportedAt, provenance: 'SIMULATED' }
  const ev2 = { eventId: makeId('EVT'), emergencyId, fromStatus: 'REPORTED', toStatus: 'RULE_PRIORITIZED', actorType: 'RULE_ENGINE', actorId: priority.basis, reason: priority.reason, occurredAt: now(), provenance: 'SIMULATED' }
  emergency.status = 'RULE_PRIORITIZED'
  state.statusHistory.unshift(ev2, ev1)
  await Promise.all([
    persist(models.Emergency, 'emergencyId', emergency),
    persist(models.EmergencyStatusHistory, 'eventId', ev1),
    persist(models.EmergencyStatusHistory, 'eventId', ev2),
  ])
  audit('EMERGENCY_REPORTED', actor.user || null, emergencyId, `${emergency.channel} · ${priority.level}`)
  io.to('command').emit('emergency:created', { emergencyId, priority: priority.level, channel: emergency.channel })
  emitUpdate(emergency)

  let dispatchResult = null
  if (intake.skipAutoDispatch !== true) {
    dispatchResult = await autoCoordinate(emergency, { actorType: 'AUTOPILOT', actorId: 'GOLDEN_HOUR_AUTOPILOT' })
  }

  return { statusCode: 201, emergency, token, dispatchResult, merged: false }
}

app.post('/api/public/emergencies', async (req, res) => {
  const body = req.body || {}
  const location = body.location || {}
  if (!Number.isFinite(Number(location.lat)) || !Number.isFinite(Number(location.lng)) || Math.abs(Number(location.lat)) > 90 || Math.abs(Number(location.lng)) > 180) {
    return res.status(422).json({ error: 'Add a location or allow location access before sending the report.' })
  }
  if (!Number.isInteger(Number(body.patientCount)) || Number(body.patientCount) < 1 || Number(body.patientCount) > 99) {
    return res.status(422).json({ error: 'Enter an approximate patient count.' })
  }
  if (!body.incidentType || !body.responsiveness) {
    return res.status(422).json({ error: 'Complete the incident and responsiveness questions.' })
  }
  const clientReportId = String(body.clientReportId || '').trim()
  if (!/^[a-z0-9-]{16,80}$/i.test(clientReportId)) {
    return res.status(422).json({ error: 'A unique report submission ID is required. Refresh and submit again.' })
  }

  const result = await createOrMergeEmergency({ ...body, clientReportId })
  const hosp = state.hospitals.find((item) => item.hospitalId === result.emergency.hospitalId)
  return res.status(result.statusCode).json({
    emergencyId: result.emergency.emergencyId,
    trackingToken: result.token,
    status: result.emergency.status,
    priority: result.emergency.priority,
    mci: result.emergency.massCasualty,
    merged: result.merged,
    mergedCount: (result.emergency.mergedReports || []).length,
    dispatch: result.dispatchResult,
    hospital: hosp ? { hospitalId: hosp.hospitalId, name: hosp.name, bedReservation: result.emergency.bedRequirement || null } : null,
    provenance: 'SIMULATED',
  })
})

app.post('/api/public/emergencies/:id/standdown', async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  const token = String(req.query.token || req.body?.token || '')
  if (!emergency || !validPublicTrackingToken(emergency, token)) {
    return res.status(404).json({ error: 'Tracking link not found.' })
  }
  if (['HANDOVER_CONFIRMED', 'CLOSED', 'STOOD_DOWN'].includes(emergency.status)) {
    return res.status(409).json({ error: 'This case is already completed or stood down.' })
  }
  for (const alert of state.preAlerts.filter((a) => a.emergencyId === emergency.emergencyId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED', 'STOOD_DOWN'].includes(a.status))) {
    if (alert.bedAssignment && !alert.arrivalConfirmedAt) await settleBedReservation(alert, 'RELEASED')
    alert.status = 'STOOD_DOWN'
    alert.closedAt = now()
  }
  for (const assignment of state.assignments.filter((a) => a.emergencyId === emergency.emergencyId && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(a.decision))) {
    assignment.decision = 'OVERRIDDEN'
    const unit = state.ambulances.find((u) => u.unitCode === assignment.unitCode)
    if (unit) {
      unit.status = 'AVAILABLE'
      unit.activeAssignmentId = null
      unit.route = []
      unit.progress = 0
    }
  }
  emergency.currentAssignmentId = null
  statusEvent(emergency, 'STOOD_DOWN', 'PUBLIC', 'REPORTER', 'Reporter marked help no longer needed.')
  audit('SOS_STOOD_DOWN_BY_REPORTER', null, emergency.emergencyId)
  emitUpdate(emergency)
  return res.json({ emergencyId: emergency.emergencyId, status: emergency.status, provenance: 'SIMULATED' })
})

app.post('/api/public/sms', async (req, res) => {
  const parsed = parseIncomingSms(req.body?.message)
  if (parsed.kind === 'INVALID') return res.status(422).json({ error: parsed.error })

  if (parsed.kind === 'CREW_STATUS') {
    const unit = state.ambulances.find((u) => u.unitCode === parsed.unitCode)
    const assignment = unit && state.assignments.find((a) => a.assignmentId === unit.activeAssignmentId)
    const emergency = assignment && state.emergencies.find((e) => e.emergencyId === assignment.emergencyId)
    if (!unit || !assignment || !emergency) {
      return res.status(404).json({ error: `No active assignment found for unit ${parsed.unitCode}.` })
    }
    if (parsed.action === 'ACCEPT' && assignment.decision === 'OFFERED') {
      assignment.decision = 'ACCEPTED'
      assignment.respondedAt = now()
      unit.status = 'EN_ROUTE'
      statusEvent(emergency, 'EN_ROUTE', 'CREW_SMS', unit.unitCode, 'Crew accepted via SMS gateway.')
      audit('CREW_SMS_ACCEPTED', null, assignment.assignmentId, parsed.rawText)
      emitUpdate(emergency)
      return res.json({ kind: 'CREW_STATUS', unitCode: unit.unitCode, status: emergency.status, emergencyId: emergency.emergencyId })
    }
    const prior = emergency.status
    const next = parsed.action === 'ACCEPT' ? 'EN_ROUTE' : parsed.action
    unit.status = next === 'HANDOVER_CONFIRMED' ? 'AVAILABLE' : next
    if (next === 'PICKED_UP') {
      const hosp = state.hospitals.find((h) => h.hospitalId === emergency.hospitalId)
      if (hosp) {
        const route = await getRoute(unit.location, hosp)
        unit.route = route.points
        unit.progress = 0
        unit.demoJourneyStage = 'TO_HOSPITAL'
        assignment.route = route.points
        assignment.etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
      }
    }
    if (next === 'AT_HOSPITAL') {
      const alert = state.preAlerts.find((a) => a.emergencyId === emergency.emergencyId && a.hospitalId === emergency.hospitalId)
      if (alert && !alert.arrivalConfirmedAt) { alert.arrivalConfirmedAt = now(); await settleBedReservation(alert, 'OCCUPIED') }
    }
    if (next === 'HANDOVER_CONFIRMED') {
      assignment.decision = 'COMPLETED'
      unit.activeAssignmentId = null
      unit.route = []
    }
    statusEvent(emergency, next, 'CREW_SMS', unit.unitCode, `Crew SMS transition from ${prior}`)
    audit('CREW_SMS_STATUS_' + next, null, emergency.emergencyId, parsed.rawText)
    emitUpdate(emergency)
    return res.json({ kind: 'CREW_STATUS', unitCode: unit.unitCode, status: emergency.status, emergencyId: emergency.emergencyId })
  }

  const result = await createOrMergeEmergency({
    ...parsed,
    clientReportId: 'sms-' + crypto.randomBytes(8).toString('hex'),
  }, { actorType: 'SMS_GATEWAY', actorId: parsed.channel })

  const hosp = state.hospitals.find((item) => item.hospitalId === result.emergency.hospitalId)
  return res.status(result.statusCode).json({
    kind: 'SOS',
    channel: parsed.channel,
    parsedLocation: parsed.locationLabel,
    emergencyId: result.emergency.emergencyId,
    trackingToken: result.token,
    status: result.emergency.status,
    priority: result.emergency.priority,
    merged: result.merged,
    dispatch: result.dispatchResult,
    hospital: hosp ? { hospitalId: hosp.hospitalId, name: hosp.name } : null,
    provenance: 'SIMULATED',
  })
})

app.get('/api/public/emergencies/:id', (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  const token = String(req.query.token || '')
  if (!emergency || !token || hashToken(token) !== emergency.publicTokenHash) {
    return res.status(404).json({ error: 'Tracking link not found. Check the link from your confirmation page.' })
  }
  return res.json(publicView(emergency))
})

app.get('/api/staff/snapshot', requireAuth, (_req, res) => res.json({
  hospitals: state.hospitals,
  facilitySummary,
  hazards: state.hazards,
  ambulances: state.ambulances,
  emergencies: state.emergencies,
  assignments: state.assignments,
  preAlerts: state.preAlerts,
  statusHistory: state.statusHistory,
  auditLogs: state.auditLogs,
  aiOversight: state.aiOversight,
  storageMode: databaseMode,
  provenance: 'SIMULATED',
  serverTime: now(),
}))

// Flowchart Node 1 & 2: 108 / private operator call intake
app.post('/api/command/emergencies', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const body = req.body || {}
  const location = body.location || { lat: 19.0178, lng: 72.8478 }
  const result = await createOrMergeEmergency({
    clientReportId: 'op108-' + crypto.randomBytes(8).toString('hex'),
    incidentType: body.incidentType || 'ROAD_ACCIDENT',
    patientCount: Number(body.patientCount) || 1,
    breathing: body.breathing || 'YES',
    responsiveness: body.responsiveness || 'Responsive',
    heavyBleeding: body.heavyBleeding || 'NO',
    notes: body.notes || '108 operator intake',
    location,
    locationLabel: body.locationLabel || `${zoneForLocation(location)} (108 Intake)`,
    locationSource: 'OPERATOR_108_INTAKE',
    channel: 'VOICE_108',
    allowSeparate: body.allowSeparate !== false,
    skipAutoDispatch: body.autoDispatch === false,
  }, { actorType: req.user.role, actorId: req.user.userId, user: req.user })

  return res.status(result.statusCode).json({
    emergency: result.emergency,
    trackingToken: result.token,
    dispatch: result.dispatchResult,
    provenance: 'SIMULATED',
  })
})

app.get('/api/command/emergencies/:id/candidates', requireAuth, requireRole('COMMAND', 'ADMIN', 'CREW'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const eligible = state.hospitals.filter((h) => h.lat && h.lng && h.eligibleForEmergencyDispatch !== false)
  const ranks = await roadEtas(eligible.map((h) => ({ lat: h.lat, lng: h.lng })), emergency.location)
  const etaMap = new Map()
  ranks.forEach((r) => etaMap.set(eligible[r.index].hospitalId, r))
  const excludedIds = state.preAlerts.filter((p) => p.emergencyId === emergency.emergencyId && ['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(p.status)).map((p) => p.hospitalId)
  const ranked = rankHospitalsForEmergency(emergency, state.hospitals, state.hazards, etaMap, excludedIds)
  const fleetCandidates = await chooseAmbulance(emergency)
  return res.json({
    emergencyId: emergency.emergencyId,
    shortlist: ranked.shortlist.slice(0, 8).map((item) => ({
      hospitalId: item.hospitalId,
      name: item.hospital.name,
      ward: item.hospital.ward,
      level: item.hospital.level,
      unitName: item.unitName,
      availableBeds: item.hospital.units[item.unitName]?.available || 0,
      etaMinutes: item.etaMinutes,
      etaRange: item.etaRange,
      score: item.score,
      dataConfidence: item.dataConfidence,
      reasons: item.reasons,
      hazards: item.hazards,
      routeSource: item.routeSource,
      sourceReference: item.hospital.sourceReference,
    })),
    excluded: ranked.excluded.slice(0, 8),
    fleet: fleetCandidates.map((c) => ({
      unitCode: c.unit.unitCode,
      serviceLevel: c.unit.serviceLevel,
      hub: c.unit.hub,
      etaMinutes: c.etaMinutes,
      routeSource: c.routeSource,
    })),
    provenance: 'SIMULATED',
  })
})

app.post('/api/command/emergencies/:id/priority', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const level = String(req.body.level || '').toUpperCase()
  const order = { P1: 1, P2: 2, P3: 3, P4: 4 }
  if (!order[level]) return res.status(422).json({ error: 'Choose P1, P2, P3, or P4.' })
  if (emergency.priority?.lockedCritical && level !== 'P1') {
    return res.status(409).json({ error: 'Red-flag critical priority (P1) is locked and cannot be lowered.' })
  }
  const currentRank = order[emergency.priority?.level] || 3
  if (order[level] > currentRank && emergency.priority?.redFlags?.length) {
    return res.status(409).json({ error: 'Rule-locked red flags cannot be downgraded.' })
  }
  const labels = { P1: 'Critical', P2: 'Serious', P3: 'Urgent', P4: 'Minor' }
  const priorLevel = emergency.priority.level
  emergency.priority = {
    ...emergency.priority,
    level,
    label: labels[level] + (emergency.massCasualty ? ' · MCI' : ''),
    confirmedBy: req.user.userId,
    confirmedAt: now(),
  }
  if (priorLevel !== level) state.aiOversight.changedByDispatcher += 1
  await persist(models.Emergency, 'emergencyId', emergency)
  audit('PRIORITY_CONFIRMED', req.user, emergency.emergencyId, `${priorLevel} -> ${level}`)
  emitUpdate(emergency)
  return res.json({ emergency, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/mci', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const active = req.body.active !== false
  emergency.mciActive = active
  emergency.massCasualty = active
  if (active && (!emergency.triageTags || !emergency.triageTags.length)) {
    emergency.triageTags = buildTriageTags(emergency.patientCount)
  }
  emergency.mciAllocations = active ? distributeMciPatients(emergency, state.hospitals, state.hazards) : []
  await persist(models.Emergency, 'emergencyId', emergency)
  audit(active ? 'MCI_MODE_ACTIVATED' : 'MCI_MODE_STOOD_DOWN', req.user, emergency.emergencyId, `${emergency.patientCount} patients`)
  emitUpdate(emergency)
  return res.json({ emergency, provenance: 'SIMULATED' })
})

app.patch('/api/command/emergencies/:id/triage-tags', requireAuth, requireRole('COMMAND', 'ADMIN', 'CREW'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  if (!emergency.triageTags || !emergency.triageTags.length) {
    emergency.triageTags = buildTriageTags(emergency.patientCount)
  }
  const allowed = ['IMMEDIATE', 'DELAYED', 'MINOR', 'DECEASED', 'UNTAGGED']
  const tag = String(req.body.category || '').toUpperCase()
  const patient = emergency.triageTags.find((item) => item.patientId === req.body.patientId)
  if (!patient || !allowed.includes(tag)) return res.status(422).json({ error: 'Choose a listed patient and valid triage tag.' })
  patient.category = tag
  patient.updatedAt = now()
  patient.updatedBy = req.user.userId
  emergency.mciActive = true
  emergency.massCasualty = true
  emergency.mciAllocations = distributeMciPatients(emergency, state.hospitals, state.hazards)
  await persist(models.Emergency, 'emergencyId', emergency)
  audit('MCI_PATIENT_TAG_UPDATED', req.user, emergency.emergencyId, patient.patientId + ':' + tag)
  emitUpdate(emergency)
  return res.json({ emergencyId: emergency.emergencyId, triageTags: emergency.triageTags, mciAllocations: emergency.mciAllocations, provenance: 'SIMULATED' })
})

app.post('/api/command/hazards/:id/toggle', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const hazard = state.hazards.find((h) => h.hazardId === req.params.id)
  if (!hazard) return res.status(404).json({ error: 'Hazard zone not found.' })
  hazard.active = typeof req.body?.active === 'boolean' ? req.body.active : !hazard.active
  audit('HAZARD_ZONE_' + (hazard.active ? 'ACTIVATED' : 'CLEARED'), req.user, hazard.hazardId, hazard.name)

  // Live tracking: ETA refresh, reroute on flood/closure + pre-alert ETA delta update
  for (const emergency of state.emergencies) {
    if (['HANDOVER_CONFIRMED', 'CLOSED', 'STOOD_DOWN'].includes(emergency.status)) continue
    const assignment = state.assignments.find((a) => a.assignmentId === emergency.currentAssignmentId)
    const unit = assignment && state.ambulances.find((u) => u.unitCode === assignment.unitCode)
    if (!assignment || !unit) continue
    const dest = emergency.status === 'PICKED_UP' || emergency.status === 'AT_HOSPITAL'
      ? state.hospitals.find((h) => h.hospitalId === emergency.hospitalId)
      : emergency.location
    if (!dest) continue
    const route = await getRoute(unit.location, dest, state.hazards)
    const oldEta = assignment.etaMinutes
    const newEta = Math.max(1, Math.ceil(route.durationSeconds / 60))
    const delta = newEta - oldEta
    assignment.route = route.points
    assignment.routeSource = route.source
    assignment.hazards = route.hazards
    assignment.etaMinutes = newEta
    assignment.etaRange = [Math.max(1, newEta - 1), newEta + 2 + (route.hazards.length ? 3 : 0)]
    assignment.routeCalculatedAt = now()
    unit.route = route.points
    unit.routeSource = route.source
    const alert = state.preAlerts.find((a) => a.emergencyId === emergency.emergencyId && a.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(a.status))
    if (alert) {
      alert.etaMinutes = newEta
      alert.atmist = { ...(alert.atmist || buildAtmistSummary(emergency)), etaDeltaMinutes: delta, floodWarning: route.hazards.map((h) => h.name).join(', ') || null }
      io.to('hospital:' + alert.hospitalId).emit('hospital:prealert', { preAlertId: alert.preAlertId, emergencyId: emergency.emergencyId, etaDelta: delta })
    }
    emitUpdate(emergency)
  }

  io.to('staff').emit('state:updated', { serverTime: now() })
  return res.json({ hazard, hazards: state.hazards, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/dispatch', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const requestedHospital = state.hospitals.find((item) => item.hospitalId === req.body.hospitalId && item.lat && item.lng && item.eligibleForEmergencyDispatch !== false)
  if (!requestedHospital) return res.status(422).json({ error: 'Choose an eligible Mumbai hospital with valid coordinates.' })

  const requestedUnitCodes = Array.isArray(req.body.unitCodes) && req.body.unitCodes.length
    ? req.body.unitCodes
    : null

  // Release any prior active assignments & unarrived hospital bed holds when re-dispatching
  for (const prev of state.assignments.filter((a) => a.emergencyId === emergency.emergencyId && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(a.decision))) {
    prev.decision = 'OVERRIDDEN'
    prev.closedAt = now()
    const prevUnit = state.ambulances.find((u) => u.unitCode === prev.unitCode)
    if (prevUnit) {
      prevUnit.status = 'AVAILABLE'
      prevUnit.activeAssignmentId = null
      prevUnit.route = []
      prevUnit.progress = 0
      await persist(models.Ambulance, 'unitCode', prevUnit)
    }
    await persist(models.DispatchAssignment, 'assignmentId', prev)
  }
  for (const prevAlert of state.preAlerts.filter((a) => a.emergencyId === emergency.emergencyId && !a.arrivalConfirmedAt && !['DECLINED', 'TIMED_OUT', 'REDIRECTED', 'STOOD_DOWN'].includes(a.status))) {
    if (prevAlert.bedAssignment) await settleBedReservation(prevAlert, 'RELEASED')
    prevAlert.status = 'REDIRECTED'
    prevAlert.closedAt = now()
    await persist(models.HospitalPreAlert, 'preAlertId', prevAlert)
  }

  const rankedUnits = await chooseAmbulance(emergency)
  const unitsToDispatch = requestedUnitCodes
    ? rankedUnits.filter((c) => requestedUnitCodes.includes(c.unit.unitCode))
    : rankedUnits.slice(0, 1)

  if (!unitsToDispatch.length) return res.status(409).json({ error: 'No eligible ambulance is currently available.' })

  const excludedHospitals = state.hospitals.filter((item) => item.hospitalId !== requestedHospital.hospitalId).map((item) => item.hospitalId)
  const hospitalMatch = await chooseHospital(emergency, excludedHospitals)
  if (!hospitalMatch) return res.status(409).json({ error: 'The selected hospital does not have enough available beds for this case.' })
  if (!(await reserveCapacity(hospitalMatch))) return res.status(409).json({ error: 'Bed reservation could not be secured.' })

  emergency.hospitalId = hospitalMatch.hospital.hospitalId
  emergency.hospitalIds = [...new Set([...(emergency.hospitalIds || []), hospitalMatch.hospital.hospitalId])]
  emergency.bedRequirement = { unit: hospitalMatch.unitName, count: hospitalMatch.reservedCount, reservationStatus: 'RESERVED_SIMULATED' }

  const createdAssignments = []
  for (let i = 0; i < unitsToDispatch.length; i += 1) {
    const cand = unitsToDispatch[i]
    const unit = cand.unit
    const route = await getRoute(unit.location, emergency.location, state.hazards)
    const etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
    const assignment = {
      assignmentId: makeId('DSP'),
      emergencyId: emergency.emergencyId,
      unitCode: unit.unitCode,
      hospitalId: hospitalMatch.hospital.hospitalId,
      decision: 'OFFERED',
      etaMinutes,
      etaRange: [Math.max(1, etaMinutes - 1), etaMinutes + 2 + (route.hazards.length ? 3 : 0)],
      route: route.points,
      routeSource: route.source,
      hazards: route.hazards,
      routeDurationSeconds: route.durationSeconds,
      routeCalculatedAt: now(),
      routeOrigin: unit.location,
      routeEtaSource: cand.routeSource,
      attempt: 1,
      offeredAt: now(),
      acknowledgementDeadlineAt: new Date(Date.now() + 60000).toISOString(),
      provenance: 'SIMULATED',
      createdAt: now(),
    }
    state.assignments.unshift(assignment)
    createdAssignments.push(assignment)
    if (i === 0) emergency.currentAssignmentId = assignment.assignmentId
    unit.status = 'ASSIGNED'
    unit.activeAssignmentId = assignment.assignmentId
    unit.route = route.points
    unit.routeSource = route.source
    unit.progress = 0
    unit.demoJourneyStage = 'TO_SCENE'
    await Promise.all([persist(models.DispatchAssignment, 'assignmentId', assignment), persist(models.Ambulance, 'unitCode', unit)])
    io.to('crew:' + unit.unitCode).emit('assignment:offered', { assignmentId: assignment.assignmentId, emergencyId: emergency.emergencyId })
  }

  const routeToHospital = await getRoute(emergency.location, hospitalMatch.hospital, state.hazards)
  const alert = {
    preAlertId: makeId('PA'),
    emergencyId: emergency.emergencyId,
    hospitalId: hospitalMatch.hospital.hospitalId,
    unitCode: createdAssignments[0].unitCode,
    priority: emergency.priority.level,
    patientCount: emergency.patientCount,
    etaMinutes: Math.max(1, hospitalMatch.etaMinutes),
    etaRange: hospitalMatch.etaRange,
    status: 'SENT',
    acknowledgementDeadlineAt: new Date(Date.now() + 120000).toISOString(),
    bedReservation: emergency.bedRequirement,
    bedAssignment: { unit: hospitalMatch.unitName, bedLabel: 'SIM-' + hospitalMatch.unitName.toUpperCase() + '-' + randomInt(1, 99), count: hospitalMatch.reservedCount, reservationStatus: 'RESERVED', assignedAt: now() },
    atmist: buildAtmistSummary(emergency, routeToHospital),
    response: null,
    route: routeToHospital.points,
    routeSource: routeToHospital.source,
    createdAt: now(),
    provenance: 'SIMULATED',
  }
  state.preAlerts.unshift(alert)
  statusEvent(emergency, 'DISPATCH_APPROVED', req.user.role, req.user.userId, `${createdAssignments.map((a) => a.unitCode).join(', ')} dispatched to ${hospitalMatch.hospital.name}`)
  await Promise.all([persist(models.HospitalPreAlert, 'preAlertId', alert), persist(models.Emergency, 'emergencyId', emergency)])
  audit('COMMAND_DISPATCH_APPROVED', req.user, createdAssignments[0].assignmentId, `${createdAssignments.length} unit(s) -> ${hospitalMatch.hospital.name}`)
  io.to('hospital:' + hospitalMatch.hospital.hospitalId).emit('hospital:prealert', { preAlertId: alert.preAlertId, emergencyId: emergency.emergencyId })
  emitUpdate(emergency)
  return res.status(201).json({ assignments: createdAssignments, alert, emergency, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/redirect', requireAuth, requireRole('COMMAND', 'ADMIN', 'CREW'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const currentAlert = state.preAlerts.find((a) => a.emergencyId === emergency.emergencyId && a.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(a.status))
  const redirected = await hospitalFallback(emergency, currentAlert, req.body?.reason || 'Approach readiness check failed — redirected to next ranked hospital')
  if (!redirected) return res.status(409).json({ error: 'No alternate hospital currently has available capacity.' })
  return res.json({ alert: redirected, emergency, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/override', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const reason = String(req.body.reason || 'Operator intervention recorded.').slice(0, 140)
  const actionType = String(req.body.action || 'STOP_DISPATCH').toUpperCase()
  const prior = emergency.status

  if (actionType === 'STOP_DISPATCH') {
    const activeAssignments = state.assignments.filter((a) => a.emergencyId === emergency.emergencyId && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(a.decision))
    for (const assignment of activeAssignments) {
      assignment.decision = 'OVERRIDDEN'
      assignment.closedAt = now()
      const unit = state.ambulances.find((item) => item.unitCode === assignment.unitCode)
      if (unit) {
        unit.status = 'AVAILABLE'
        unit.activeAssignmentId = null
        unit.route = []
        unit.progress = 0
        await persist(models.Ambulance, 'unitCode', unit)
      }
      await persist(models.DispatchAssignment, 'assignmentId', assignment)
    }
    const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status))
    if (alert) {
      if (alert.bedAssignment && !alert.arrivalConfirmedAt) await settleBedReservation(alert, 'RELEASED')
      alert.status = 'DECLINED'
      alert.closedAt = now()
      await persist(models.HospitalPreAlert, 'preAlertId', alert)
    }
    emergency.currentAssignmentId = null
    emergency.hospitalId = null
    emergency.bedRequirement = null
    emergency.hospitalSearchPending = false
    emergency.nextCoordinationRetryAt = null
    statusEvent(emergency, 'DISPATCH_STOPPED', req.user.role, req.user.userId, reason)
    audit('COMMAND_DISPATCH_STOPPED', req.user, emergency.emergencyId, `${prior}: ${reason}`)
    emitUpdate(emergency)
    return res.json({ emergency, provenance: 'SIMULATED' })
  }

  audit('COMMAND_INTERVENTION', req.user, emergency.emergencyId, reason)
  emitUpdate(emergency)
  return res.json({ emergency, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/close', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  if (emergency.status !== 'HANDOVER_CONFIRMED') return res.status(409).json({ error: 'Close a case only after crew handover is confirmed.' })
  const allowedOutcomes = ['TREATED_STABILIZED', 'TRANSFERRED', 'NOT_ADMITTED', 'UNKNOWN']
  const outcome = String(req.body.outcome || 'UNKNOWN').toUpperCase()
  if (!allowedOutcomes.includes(outcome)) return res.status(422).json({ error: 'Choose a valid case outcome.' })
  const note = String(req.body.note || '').trim().slice(0, 240)
  emergency.outcome = { status: outcome, note, recordedBy: req.user.userId, recordedAt: now(), provenance: 'SIMULATED' }
  statusEvent(emergency, 'CLOSED', req.user.role, req.user.userId, 'Case closed with outcome: ' + outcome)
  await persist(models.Emergency, 'emergencyId', emergency)
  audit('CASE_CLOSED_WITH_OUTCOME', req.user, emergency.emergencyId, outcome)
  emitUpdate(emergency)
  return res.json({ emergency, provenance: 'SIMULATED' })
})

app.get('/api/crew/assignment', requireAuth, requireRole('CREW', 'ADMIN'), (req, res) => {
  const unitCode = String(req.query.unitCode || req.user.unitCode || 'ALS-1')
  const unit = state.ambulances.find((item) => item.unitCode === unitCode)
  const assignment = state.assignments.find((item) => item.unitCode === unitCode && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(item.decision))
  const emergency = assignment && state.emergencies.find((item) => item.emergencyId === assignment.emergencyId)
  const hospital = emergency && state.hospitals.find((item) => item.hospitalId === emergency.hospitalId)
  const preAlert = emergency && hospital && state.preAlerts.find((p) => p.emergencyId === emergency.emergencyId && p.hospitalId === hospital.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(p.status))
  return res.json({ ambulance: unit, assignment: assignment || null, emergency: emergency || null, hospital: hospital || null, preAlert: preAlert || null, provenance: 'SIMULATED' })
})

app.post('/api/crew/assignments/:id/respond', requireAuth, requireRole('CREW', 'ADMIN'), async (req, res) => {
  const assignment = state.assignments.find((item) => item.assignmentId === req.params.id)
  if (!assignment) return res.status(404).json({ error: 'Assignment not found.' })
  const emergency = state.emergencies.find((item) => item.emergencyId === assignment.emergencyId)
  const decision = req.body.decision === 'ACCEPT' ? 'ACCEPTED' : req.body.decision === 'REJECT' ? 'REJECTED' : null
  if (!decision) return res.status(422).json({ error: 'Choose accept or reject.' })
  if (assignment.decision !== 'OFFERED') return res.status(409).json({ error: 'This assignment offer has already been settled.' })
  assignment.decision = decision
  assignment.respondedAt = now()
  const unit = state.ambulances.find((item) => item.unitCode === assignment.unitCode)
  if (decision === 'ACCEPTED') {
    if (unit) {
      unit.status = 'EN_ROUTE'
      unit.demoJourneyStage = 'TO_SCENE'
      unit.progress = 0
    }
    if (!['EN_ROUTE', 'AT_SCENE', 'PICKED_UP', 'AT_HOSPITAL', 'HANDOVER_CONFIRMED'].includes(emergency.status)) {
      statusEvent(emergency, 'EN_ROUTE', 'CREW', req.user.userId, `${assignment.unitCode} accepted assignment`)
    }
    await Promise.all([persist(models.DispatchAssignment, 'assignmentId', assignment), persist(models.Ambulance, 'unitCode', unit), persist(models.Emergency, 'emergencyId', emergency)])
    audit('CREW_ACCEPTED_ASSIGNMENT', req.user, assignment.assignmentId, assignment.unitCode)
  } else {
    await dispatchBackup(emergency, assignment, 'crew-rejected')
    audit('CREW_DECLINED_ASSIGNMENT', req.user, assignment.assignmentId, assignment.unitCode)
  }
  emitUpdate(emergency)
  return res.json({ assignment, emergency, provenance: 'SIMULATED' })
})

app.post('/api/crew/emergencies/:id/status', requireAuth, requireRole('CREW', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const allowedFrom = {
    AT_SCENE: ['EN_ROUTE', 'ASSIGNED', 'DISPATCH_APPROVED'],
    PICKED_UP: ['AT_SCENE'],
    AT_HOSPITAL: ['PICKED_UP'],
    HANDOVER_CONFIRMED: ['AT_HOSPITAL'],
  }
  const next = req.body.status
  if (!allowedFrom[next]) return res.status(422).json({ error: 'Choose a valid crew status.' })
  if (!allowedFrom[next].includes(emergency.status)) return res.status(409).json({ error: 'That status cannot follow ' + emergency.status + '.' })
  const prior = emergency.status
  emergency.status = next
  emergency.updatedAt = now()
  const event = { eventId: makeId('EVT'), emergencyId: emergency.emergencyId, fromStatus: prior, toStatus: next, actorType: req.user.role, actorId: req.user.userId, occurredAt: now(), provenance: 'SIMULATED' }
  state.statusHistory.unshift(event)
  const assignment = req.body.unitCode
    ? state.assignments.find((item) => item.emergencyId === emergency.emergencyId && item.unitCode === req.body.unitCode && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(item.decision))
    : state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
  const unit = assignment && state.ambulances.find((item) => item.unitCode === assignment.unitCode)
  if (unit) unit.status = next
  if (assignment && next === 'PICKED_UP') {
    const hospital = state.hospitals.find((item) => item.hospitalId === (assignment.hospitalId || emergency.hospitalId))
    if (unit && hospital) {
      const route = await getRoute(unit.location, hospital, state.hazards)
      unit.route = route.points
      unit.routeSource = route.source
      unit.progress = 0
      unit.demoJourneyStage = 'TO_HOSPITAL'
      assignment.route = route.points
      assignment.routeSource = route.source
      assignment.hazards = route.hazards
      assignment.routeDurationSeconds = route.durationSeconds
      assignment.routeCalculatedAt = now()
      assignment.routeOrigin = unit.location
      assignment.etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
      assignment.etaRange = [Math.max(1, assignment.etaMinutes - 1), assignment.etaMinutes + 2 + (route.hazards.length ? 3 : 0)]
      assignment.updatedAt = now()
      await Promise.all([persist(models.Ambulance, 'unitCode', unit), persist(models.DispatchAssignment, 'assignmentId', assignment)])
    }
  }
  if (assignment && next === 'AT_HOSPITAL') {
    const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status))
    if (alert && !alert.arrivalConfirmedAt) {
      alert.arrivalConfirmedAt = now()
      await settleBedReservation(alert, 'OCCUPIED')
      audit('HOSPITAL_ARRIVAL_CONFIRMED', req.user, alert.preAlertId, 'Crew confirmed arrival')
    }
  }
  if (assignment && next === 'HANDOVER_CONFIRMED') {
    for (const activeAssign of state.assignments.filter((item) => item.emergencyId === emergency.emergencyId && !['COMPLETED', 'REJECTED', 'TIMED_OUT', 'OVERRIDDEN'].includes(item.decision))) {
      activeAssign.decision = 'COMPLETED'
      activeAssign.completedAt = now()
      activeAssign.updatedAt = now()
      const assignedUnit = state.ambulances.find((item) => item.unitCode === activeAssign.unitCode)
      if (assignedUnit) {
        assignedUnit.status = 'AVAILABLE'
        assignedUnit.activeAssignmentId = null
        assignedUnit.route = []
        assignedUnit.demoJourneyStage = null
        await persist(models.Ambulance, 'unitCode', assignedUnit)
      }
      await persist(models.DispatchAssignment, 'assignmentId', activeAssign)
    }
    const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED', 'STOOD_DOWN'].includes(item.status))
    if (alert) alert.handoverAt = now()
  }
  await persist(models.Emergency, 'emergencyId', emergency)
  void persist(models.EmergencyStatusHistory, 'eventId', event)
  audit('CREW_STATUS_' + next, req.user, emergency.emergencyId, unit ? unit.unitCode : '')
  emitUpdate(emergency)
  return res.json({ emergency, provenance: 'SIMULATED' })
})

app.post('/api/crew/emergencies/:id/prealert-update', requireAuth, requireRole('CREW', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  const note = String(req.body.treatmentNote || req.body.conditionUpdate || '').trim().slice(0, 200)
  const etaDelta = Number(req.body.etaDeltaMinutes || 0)
  if (note) emergency.crewTreatmentNote = note
  const assignment = state.assignments.find((a) => a.assignmentId === emergency.currentAssignmentId)
  if (assignment && Number.isFinite(etaDelta) && etaDelta !== 0) {
    assignment.etaMinutes = Math.max(1, assignment.etaMinutes + etaDelta)
    assignment.etaRange = [Math.max(1, assignment.etaMinutes - 1), assignment.etaMinutes + 3]
  }
  const alert = state.preAlerts.find((a) => a.emergencyId === emergency.emergencyId && a.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(a.status))
  if (alert) {
    alert.etaMinutes = assignment ? assignment.etaMinutes : alert.etaMinutes
    alert.atmist = {
      ...(alert.atmist || buildAtmistSummary(emergency)),
      treatment: note || alert.atmist?.treatment,
      signs: req.body.signs || alert.atmist?.signs,
      etaDeltaMinutes: etaDelta,
    }
    io.to('hospital:' + alert.hospitalId).emit('hospital:prealert', { preAlertId: alert.preAlertId, emergencyId: emergency.emergencyId, conditionUpdated: true })
  }
  audit('PREALERT_CONDITION_ETA_UPDATED', req.user, emergency.emergencyId, `${note || 'ETA delta ' + etaDelta + 'm'}`)
  emitUpdate(emergency)
  return res.json({ emergency, preAlert: alert || null, provenance: 'SIMULATED' })
})

app.patch('/api/crew/location', requireAuth, requireRole('CREW', 'ADMIN'), async (req, res) => {
  const requestedUnitCode = String(req.body.unitCode || req.user.unitCode || 'ALS-1')
  const unit = state.ambulances.find((item) => item.unitCode === requestedUnitCode)
  const lat = Number(req.body.lat)
  const lng = Number(req.body.lng)
  const accuracy = Number(req.body.accuracy)
  if (!unit || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return res.status(422).json({ error: 'Send a valid GPS coordinate.' })
  }
  if (Number.isFinite(accuracy) && accuracy > 150) {
    return res.status(422).json({ error: 'GPS accuracy is too low to update the route.' })
  }
  unit.location = { lat, lng }
  unit.locationUpdatedAt = now()
  unit.locationProvenance = 'DEVICE_GPS'
  unit.locationAccuracyM = Number.isFinite(accuracy) ? accuracy : null
  const emergency = state.emergencies.find((item) => item.currentAssignmentId === unit.activeAssignmentId)
  if (emergency && emergency.status === 'EN_ROUTE' && unit.demoJourneyStage === 'TO_SCENE' && distance(unit.location, emergency.location) <= 0.15) {
    statusEvent(emergency, 'AT_SCENE', 'GEOFENCE', unit.unitCode, 'Device GPS entered the incident geofence.')
    unit.status = 'AT_SCENE'
  } else if (emergency && emergency.status === 'PICKED_UP') {
    const hospital = state.hospitals.find((item) => item.hospitalId === emergency.hospitalId)
    if (hospital && distance(unit.location, hospital) <= 0.15) {
      statusEvent(emergency, 'AT_HOSPITAL', 'GEOFENCE', unit.unitCode, 'Device GPS entered the receiving facility geofence.')
      unit.status = 'AT_HOSPITAL'
    }
  }
  const alert = emergency && state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status))
  if (emergency && emergency.status === 'AT_HOSPITAL' && alert && !alert.arrivalConfirmedAt) {
    alert.arrivalConfirmedAt = now()
    await settleBedReservation(alert, 'OCCUPIED')
    audit('AUTOMATIC_HOSPITAL_ARRIVAL', null, emergency.emergencyId, 'Device GPS geofence')
  }
  const assignment = emergency && state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
  const destination = emergency && (emergency.status === 'PICKED_UP'
    ? state.hospitals.find((item) => item.hospitalId === emergency.hospitalId)
    : emergency.status === 'EN_ROUTE' ? emergency.location : null)
  const routeRecalculationDue = assignment && (!assignment.routeCalculatedAt
    || Date.now() - new Date(assignment.routeCalculatedAt).getTime() >= 15000
    || distance(assignment.routeOrigin || unit.location, unit.location) >= 0.2)
  if (assignment && destination && routeRecalculationDue) {
    const route = await getRoute(unit.location, destination, state.hazards)
    assignment.route = route.points
    assignment.routeSource = route.source
    assignment.hazards = route.hazards
    assignment.routeDurationSeconds = route.durationSeconds
    assignment.etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
    assignment.routeCalculatedAt = now()
    assignment.routeOrigin = unit.location
    unit.route = route.points
    unit.routeSource = route.source
    await persist(models.DispatchAssignment, 'assignmentId', assignment)
  }
  await persist(models.Ambulance, 'unitCode', unit)
  if (emergency) emitUpdate(emergency)
  io.to('staff').emit('gps:updated', { unitCode: unit.unitCode, location: unit.location, accuracy: unit.locationAccuracyM, updatedAt: unit.locationUpdatedAt, provenance: 'DEVICE_GPS' })
  return res.json({ ambulance: unit, provenance: 'DEVICE_GPS' })
})

app.get('/api/hospital/overview', requireAuth, requireRole('HOSPITAL', 'ADMIN'), (req, res) => {
  const hospitalId = String(req.query.hospitalId || req.user.hospitalId || (state.hospitals.find((item) => item.lat) || {}).hospitalId)
  const hospital = state.hospitals.find((item) => item.hospitalId === hospitalId)
  if (!hospital) return res.status(404).json({ error: 'Choose a mapped demo hospital.' })
  const preAlerts = state.preAlerts.filter((item) => item.hospitalId === hospitalId)
  return res.json({ hospital, preAlerts, provenance: 'SIMULATED' })
})

app.post('/api/hospital/prealerts/:id/respond', requireAuth, requireRole('HOSPITAL', 'ADMIN'), async (req, res) => {
  const alert = state.preAlerts.find((item) => item.preAlertId === req.params.id)
  if (!alert) return res.status(404).json({ error: 'Pre-alert not found.' })
  const response = req.body.decision === 'ACCEPT' ? 'ACCEPTED' : req.body.decision === 'DECLINE' ? 'DECLINED' : null
  if (!response) return res.status(422).json({ error: 'Choose accept or decline.' })
  if (alert.arrivalConfirmedAt || ['ACCEPTED', 'DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(alert.status)) {
    return res.status(409).json({ error: 'This pre-alert has already been acknowledged or closed.' })
  }
  alert.status = response
  alert.response = { decision: response, reason: String(req.body.reason || '').slice(0, 120), respondedBy: req.user.userId, respondedAt: now() }
  const emergency = state.emergencies.find((item) => item.emergencyId === alert.emergencyId)
  const event = { eventId: makeId('EVT'), emergencyId: emergency.emergencyId, fromStatus: emergency.status, toStatus: response === 'ACCEPTED' ? 'HOSPITAL_READY' : 'HOSPITAL_DECLINED', actorType: req.user.role, actorId: req.user.userId, reason: alert.response.reason, occurredAt: now(), provenance: 'SIMULATED' }
  state.statusHistory.unshift(event)
  await persist(models.HospitalPreAlert, 'preAlertId', alert)
  await persist(models.Emergency, 'emergencyId', emergency)
  void persist(models.EmergencyStatusHistory, 'eventId', event)
  audit('HOSPITAL_' + response, req.user, alert.preAlertId, alert.response.reason || (response === 'ACCEPTED' ? 'Soft-hold confirmed on bed & team' : 'Hospital declined'))
  if (response === 'DECLINED') await hospitalFallback(emergency, alert, alert.response.reason || 'hospital-declined')
  emitUpdate(emergency)
  return res.json({ alert, emergency, provenance: 'SIMULATED' })
})

app.patch('/api/hospital/beds/:id', requireAuth, requireRole('HOSPITAL', 'ADMIN'), async (req, res) => {
  const hospital = state.hospitals.find((item) => item.hospitalId === req.params.id)
  if (!hospital) return res.status(404).json({ error: 'Hospital not found.' })
  const unit = String(req.body.unit || '').toLowerCase()
  if (!['emergency', 'trauma', 'icu', 'burns', 'cardiac'].includes(unit)) {
    return res.status(422).json({ error: 'Choose emergency, trauma, icu, burns, or cardiac.' })
  }
  const currentUnit = hospital.units[unit] || emptyDemoUnit()
  const capacity = req.body.capacity !== undefined ? Number(req.body.capacity) : Number(currentUnit.capacity || 0)
  const available = req.body.available !== undefined ? Number(req.body.available) : Number(currentUnit.available || 0)
  const nextStatus = req.body.status ? String(req.body.status).toUpperCase() : (currentUnit.status || 'ACCEPTING')
  if (!['ACCEPTING', 'LIMITED', 'DIVERTING'].includes(nextStatus)) {
    return res.status(422).json({ error: 'Choose ACCEPTING, LIMITED, or DIVERTING.' })
  }
  const reserved = Number(currentUnit.reserved || 0)
  const adjustedCapacity = Math.max(capacity, available + reserved)
  const occupied = Math.max(0, adjustedCapacity - available - reserved)
  if (!Number.isInteger(available) || available < 0) {
    return res.status(422).json({ error: 'Available beds must be zero or greater.' })
  }
  hospital.units[unit] = { capacity: adjustedCapacity, available, occupied, reserved, status: nextStatus }
  hospital.unitsUpdatedAt = now()
  hospital.unitsProvenance = 'SIMULATED'
  const allDiverting = ['emergency', 'trauma', 'icu'].every((k) => hospital.units[k]?.status === 'DIVERTING')
  const anyDiverting = ['emergency', 'trauma', 'icu'].some((k) => hospital.units[k]?.status === 'DIVERTING')
  hospital.acceptance = allDiverting ? 'DIVERTING' : anyDiverting || nextStatus === 'LIMITED' ? 'LIMITED' : 'ACCEPTING'
  await persistHospital(hospital)
  audit('SIMULATED_BED_COUNT_UPDATED', req.user, hospital.hospitalId, `${unit}: ${available} free (${nextStatus})`)
  io.to('staff').emit('beds:updated', { hospitalId: hospital.hospitalId, unit, counts: hospital.units[unit], updatedAt: hospital.unitsUpdatedAt, provenance: 'SIMULATED' })

  // Flowchart: "Hospital still ready on approach? -> No -> Redirect to next ranked hospital; notify both hospitals and family"
  if (nextStatus === 'DIVERTING') {
    const affectedAlerts = state.preAlerts.filter(
      (a) => a.hospitalId === hospital.hospitalId && !a.arrivalConfirmedAt && ['SENT', 'ACCEPTED', 'AUTO_ACCEPTED'].includes(a.status) && a.bedAssignment?.unit === unit,
    )
    for (const alert of affectedAlerts) {
      const emergency = state.emergencies.find((e) => e.emergencyId === alert.emergencyId)
      if (emergency && !['AT_HOSPITAL', 'HANDOVER_CONFIRMED', 'CLOSED', 'STOOD_DOWN'].includes(emergency.status)) {
        await hospitalFallback(emergency, alert, `${hospital.name} ${unit} switched to DIVERTING on approach`)
      }
    }
  }

  return res.json({ hospital, provenance: 'SIMULATED' })
})

app.post('/api/hospital/prealerts/:id/arrival', requireAuth, requireRole('HOSPITAL', 'ADMIN'), async (req, res) => {
  const alert = state.preAlerts.find((item) => item.preAlertId === req.params.id)
  if (!alert) return res.status(404).json({ error: 'Pre-alert not found.' })
  if (alert.arrivalConfirmedAt) return res.json({ alert, provenance: 'SIMULATED' })
  const emergency = state.emergencies.find((item) => item.emergencyId === alert.emergencyId)
  if (!emergency) return res.status(404).json({ error: 'Emergency case not found.' })
  alert.arrivalConfirmedAt = now()
  await settleBedReservation(alert, 'OCCUPIED')
  if (emergency.status !== 'AT_HOSPITAL') statusEvent(emergency, 'AT_HOSPITAL', 'HOSPITAL', req.user.userId, 'Hospital staff confirmed ambulance arrival.')
  const assignment = state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
  const unit = assignment && state.ambulances.find((item) => item.unitCode === assignment.unitCode)
  if (unit) { unit.status = 'AT_HOSPITAL'; await persist(models.Ambulance, 'unitCode', unit) }
  await Promise.all([persist(models.HospitalPreAlert, 'preAlertId', alert), persist(models.Emergency, 'emergencyId', emergency)])
  audit('HOSPITAL_ARRIVAL_CONFIRMED', req.user, alert.preAlertId)
  emitUpdate(emergency)
  return res.json({ alert, emergency, provenance: 'SIMULATED' })
})

app.post('/api/hospital/prealerts/:id/bed-assignment', requireAuth, requireRole('HOSPITAL', 'ADMIN'), async (req, res) => {
  const alert = state.preAlerts.find((item) => item.preAlertId === req.params.id)
  if (!alert) return res.status(404).json({ error: 'Pre-alert not found.' })
  if (alert.bedAssignment && alert.bedAssignment.reservationStatus === 'OCCUPIED') {
    return res.json({ alert, bedAssignment: alert.bedAssignment, provenance: 'SIMULATED' })
  }
  const hospital = state.hospitals.find((item) => item.hospitalId === alert.hospitalId)
  const unitName = String(req.body.unit || alert.bedAssignment?.unit || 'emergency').toLowerCase()
  const unit = hospital && hospital.units[unitName]
  if (!unit) return res.status(422).json({ error: 'Choose an eligible hospital unit.' })
  if (!alert.bedAssignment) {
    if (unit.available < Math.max(1, Number(alert.patientCount) || 1)) return res.status(409).json({ error: 'No free beds are available in that unit.' })
    const count = Math.max(1, Number(alert.patientCount) || 1)
    unit.available -= count
    unit.occupied = Number(unit.occupied || 0) + count
    alert.bedAssignment = { unit: unitName, bedLabel: String(req.body.bedLabel || ('SIM-' + unitName.toUpperCase() + '-' + randomInt(1, 99))).slice(0, 24), count, reservationStatus: 'OCCUPIED', assignedAt: now() }
  } else {
    alert.bedAssignment.bedLabel = String(req.body.bedLabel || alert.bedAssignment.bedLabel).slice(0, 24)
  }
  hospital.unitsUpdatedAt = now()
  await Promise.all([persistHospital(hospital), persist(models.HospitalPreAlert, 'preAlertId', alert)])
  audit('HOSPITAL_BED_ASSIGNED', req.user, alert.preAlertId, alert.bedAssignment.bedLabel)
  io.to('staff').emit('beds:updated', { hospitalId: hospital.hospitalId, unit: unitName, counts: unit, updatedAt: hospital.unitsUpdatedAt, provenance: 'SIMULATED' })
  return res.status(201).json({ alert, bedAssignment: alert.bedAssignment, provenance: 'SIMULATED' })
})

app.get('/api/admin/overview', requireAuth, requireRole('ADMIN', 'COMMAND'), (req, res) => {
  const windowParam = String(req.query.window || '7d')
  const cutoffHours = windowParam === '24h' ? 24 : windowParam === '30d' ? 24 * 30 : 24 * 7
  const cutoffMs = Date.now() - cutoffHours * 3600000
  const histWindow = simulatedHistory.filter((h) => new Date(h.reportedAt).getTime() >= cutoffMs)

  const liveRecords = state.emergencies.map((e) => {
    const events = state.statusHistory.filter((ev) => ev.emergencyId === e.emergencyId)
    const dispatchEv = events.find((ev) => ['DISPATCH_APPROVED', 'ASSIGNED', 'EN_ROUTE'].includes(ev.toStatus))
    const sceneEv = events.find((ev) => ev.toStatus === 'AT_SCENE')
    const hospEv = events.find((ev) => ev.toStatus === 'AT_HOSPITAL')
    const handoverEv = events.find((ev) => ev.toStatus === 'HANDOVER_CONFIRMED')
    const callToDispatchSec = dispatchEv ? Math.max(5, Math.round((new Date(dispatchEv.occurredAt) - new Date(e.reportedAt)) / 1000)) : null
    const dispatchToSceneMin = dispatchEv && sceneEv ? Math.max(1, Number(((new Date(sceneEv.occurredAt) - new Date(dispatchEv.occurredAt)) / 60000).toFixed(1))) : null
    const sceneToHospitalMin = sceneEv && hospEv ? Math.max(1, Number(((new Date(hospEv.occurredAt) - new Date(sceneEv.occurredAt)) / 60000).toFixed(1))) : null
    const arrivalToHandoverMin = hospEv && handoverEv ? Math.max(1, Number(((new Date(handoverEv.occurredAt) - new Date(hospEv.occurredAt)) / 60000).toFixed(1))) : null
    const totalGoldenMin = handoverEv ? Math.max(1, Number(((new Date(handoverEv.occurredAt) - new Date(e.reportedAt)) / 60000).toFixed(1))) : null
    return {
      zone: e.zone || zoneForLocation(e.location),
      priority: e.priority?.level || 'P3',
      channel: e.channel === 'CODED_SMS' || e.channel === 'PLAIN_TEXT_SMS' ? 'SMS' : (e.channel || 'APP'),
      reportedAt: e.reportedAt,
      callToDispatchSec,
      dispatchToSceneMin,
      sceneToHospitalMin,
      arrivalToHandoverMin,
      totalGoldenMin,
      rightHospitalFirstTime: !(e.redirectHistory && e.redirectHistory.length > 0),
    }
  })

  const combined = [...histWindow, ...liveRecords]
  const percentile = (arr, p) => {
    const sorted = arr.filter((v) => v != null).sort((a, b) => a - b)
    if (!sorted.length) return null
    return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)].toFixed(1))
  }

  const p1DispatchSec = combined.filter((r) => r.priority === 'P1').map((r) => r.callToDispatchSec)
  const allDispatchSec = combined.map((r) => r.callToDispatchSec)
  const dispatchToScene = combined.map((r) => r.dispatchToSceneMin)
  const sceneToHospital = combined.map((r) => r.sceneToHospitalMin)
  const arrivalToHandover = combined.map((r) => r.arrivalToHandoverMin)
  const totalGolden = combined.map((r) => r.totalGoldenMin)

  const stages = [
    { label: 'Call -> dispatch (P1)', sub: 'The fastest minute to save', unit: 'sec', median: percentile(p1DispatchSec, 0.5), p90: percentile(p1DispatchSec, 0.9), sampleSize: p1DispatchSec.filter(Boolean).length },
    { label: 'Call -> dispatch (all)', sub: 'Dispatcher + AI speed', unit: 'min', median: percentile(allDispatchSec.map((s) => s != null ? s / 60 : null), 0.5), p90: percentile(allDispatchSec.map((s) => s != null ? s / 60 : null), 0.9), sampleSize: allDispatchSec.filter(Boolean).length },
    { label: 'Dispatch -> scene', sub: 'Mumbai fleet coverage', unit: 'min', median: percentile(dispatchToScene, 0.5), p90: percentile(dispatchToScene, 0.9), sampleSize: dispatchToScene.filter(Boolean).length },
    { label: 'Scene -> hospital', sub: 'On-scene care + transport', unit: 'min', median: percentile(sceneToHospital, 0.5), p90: percentile(sceneToHospital, 0.9), sampleSize: sceneToHospital.filter(Boolean).length },
    { label: 'Arrival -> handover', sub: 'Ambulance turnaround at ER', unit: 'min', median: percentile(arrivalToHandover, 0.5), p90: percentile(arrivalToHandover, 0.9), sampleSize: arrivalToHandover.filter(Boolean).length },
    { label: 'Call -> handover (total)', sub: 'The golden hour', unit: 'min', median: percentile(totalGolden, 0.5), p90: percentile(totalGolden, 0.9), sampleSize: totalGolden.filter(Boolean).length },
  ]

  const priorityMix = { P1: 0, P2: 0, P3: 0, P4: 0 }
  const sosArrivalMix = { APP: 0, VOICE_108: 0, SMS: 0, OFFLINE_QUEUE: 0 }
  const zoneBuckets = new Map()
  const nowHourMs = Date.now()
  const callsPerHour = Array.from({ length: 24 }, (_, idx) => ({ hourOffset: 23 - idx, count: 0 }))

  for (const r of combined) {
    priorityMix[r.priority] = (priorityMix[r.priority] || 0) + 1
    sosArrivalMix[r.channel] = (sosArrivalMix[r.channel] || 0) + 1
    if (r.dispatchToSceneMin != null) {
      if (!zoneBuckets.has(r.zone)) zoneBuckets.set(r.zone, [])
      zoneBuckets.get(r.zone).push(r.dispatchToSceneMin)
    }
    const ageHours = Math.floor((nowHourMs - new Date(r.reportedAt).getTime()) / 3600000)
    if (ageHours >= 0 && ageHours < 24) {
      callsPerHour[23 - ageHours].count += 1
    }
  }

  const blindSpots = [...zoneBuckets.entries()]
    .map(([zone, vals]) => ({
      zone,
      medianToSceneMin: percentile(vals, 0.5),
      p90Min: percentile(vals, 0.9),
      cases: vals.length,
    }))
    .sort((a, b) => (b.medianToSceneMin || 0) - (a.medianToSceneMin || 0))

  const rightHospitalCount = combined.filter((r) => r.rightHospitalFirstTime).length
  const smsOfflineCount = (sosArrivalMix.SMS || 0) + (sosArrivalMix.OFFLINE_QUEUE || 0)
  const active = state.emergencies.filter((item) => !['HANDOVER_CONFIRMED', 'CLOSED', 'STOOD_DOWN'].includes(item.status)).length
  const completed = state.emergencies.filter((item) => ['HANDOVER_CONFIRMED', 'CLOSED'].includes(item.status)).length
  const busyUnits = state.ambulances.filter((unit) => !['AVAILABLE', 'ON_STANDBY'].includes(unit.status)).length
  const utilization = Math.round((busyUnits / state.ambulances.length) * 100)

  const histAi = {
    suggestions: histWindow.filter((h) => h.aiSuggested).length + state.aiOversight.suggestions,
    agreedWithRules: histWindow.filter((h) => h.aiSuggested && h.aiAgreedWithRules).length + state.aiOversight.agreedWithRules,
    raisedPriority: histWindow.filter((h) => h.aiRaisedPriority).length + state.aiOversight.raisedPriority,
    changedByDispatcher: histWindow.filter((h) => h.dispatcherChangedAi).length + state.aiOversight.changedByDispatcher,
  }

  const auditCategory = String(req.query.auditCategory || 'ALL').toUpperCase()
  const audits = state.auditLogs.filter((a) => auditCategory === 'ALL' || a.category === auditCategory).slice(0, 40)

  return res.json({
    window: windowParam,
    seededHistoryCount: histWindow.length,
    liveSessionCount: state.emergencies.length,
    active,
    completed,
    ambulanceUtilization: utilization,
    kpis: {
      callToDispatchP1Sec: stages[0].median,
      callToDispatchP1P90Sec: stages[0].p90,
      dispatchToSceneMin: stages[2].median,
      dispatchToSceneP90Min: stages[2].p90,
      rightHospitalFirstTimePct: combined.length ? Math.round((rightHospitalCount / combined.length) * 100) : 100,
      rightHospitalCount,
      totalTransports: combined.length,
      handoverDelayMin: stages[4].median,
      handoverDelayP90Min: stages[4].p90,
      smsOfflineSharePct: combined.length ? Math.round((smsOfflineCount / combined.length) * 100) : 0,
    },
    stages,
    callsPerHour,
    priorityMix,
    sosArrivalMix,
    blindSpots,
    aiOversight: histAi,
    hospitalCount: registry.length,
    mappedHospitals: state.hospitals.length,
    csvRecordCount: facilitySummary.csvRows,
    kmlPlacemarkCount: facilitySummary.totalKmlPlacemarks,
    excludedFacilitiesCount: facilitySummary.excludedNonEmergencyFacilities,
    facilitySummary,
    emergencyCount: state.emergencies.length,
    followUps: state.emergencies.filter((item) => item.status === 'HANDOVER_CONFIRMED').slice(0, 12).map((item) => ({
      emergencyId: item.emergencyId,
      incidentType: item.incidentType,
      patientCount: item.patientCount,
      hospitalId: item.hospitalId,
      handoverAt: (state.statusHistory.find((event) => event.emergencyId === item.emergencyId && event.toStatus === 'HANDOVER_CONFIRMED') || {}).occurredAt || null,
    })),
    capacityDatasetRecords: capacityDataset.length,
    audits,
    provenance: 'SIMULATED',
  })
})

app.get('/api/admin/facilities', requireAuth, requireRole('ADMIN', 'COMMAND'), (req, res) => {
  const category = String(req.query.category || '').trim().toUpperCase()
  const query = String(req.query.q || '').trim().toLowerCase()
  const unresolvedOnly = req.query.unresolved === 'true'
  const filtered = state.allFacilities.filter((item) => {
    if (category && item.facilityCategory !== category) return false
    if (unresolvedOnly && item.coordinateStatus !== 'MISSING_COORDINATES') return false
    if (query && !(item.name + ' ' + (item.ward || '') + ' ' + (item.address || '')).toLowerCase().includes(query)) return false
    return true
  })
  return res.json({
    facilities: filtered.slice(0, 150),
    totalMatching: filtered.length,
    summary: facilitySummary,
    provenance: 'USER_SUPPLIED_REFERENCE',
  })
})

async function seedExampleEmergencies() {
  if (state.emergencies.length > 0) return state.emergencies

  // Example 1: P1 Road Accident near Dadar TT / Hindmata (auto-dispatched, ALS en route)
  const ex1 = await createOrMergeEmergency({
    clientReportId: 'demo-ex-dadar-p1-000001',
    incidentType: 'ROAD_ACCIDENT',
    patientCount: 2,
    breathing: 'NO',
    responsiveness: 'Not responding',
    heavyBleeding: 'YES',
    notes: 'Two-wheeler collision near Hindmata flyover',
    location: { lat: 19.0178, lng: 72.8478 },
    locationLabel: 'Dadar TT / Hindmata, Mumbai',
    locationSource: 'GPS',
    channel: 'APP',
    allowSeparate: true,
  }, { actorType: 'DEMO_SEED', actorId: 'MUMBAI_108_SEED' })

  if (ex1.emergency?.currentAssignmentId) {
    const a1 = state.assignments.find((a) => a.assignmentId === ex1.emergency.currentAssignmentId)
    const u1 = a1 && state.ambulances.find((u) => u.unitCode === a1.unitCode)
    if (a1 && u1) {
      a1.decision = 'ACCEPTED'
      a1.respondedAt = now()
      u1.status = 'EN_ROUTE'
      statusEvent(ex1.emergency, 'EN_ROUTE', 'CREW', u1.unitCode, 'Example crew en route to Dadar scene')
    }
  }

  // Example 2: P2 Chest Pain near Bandra West (awaiting Crew acceptance + Hospital ER ATMIST response)
  const ex2 = await createOrMergeEmergency({
    clientReportId: 'demo-ex-bandra-p2-000002',
    incidentType: 'CHEST_PAIN',
    patientCount: 1,
    breathing: 'YES',
    responsiveness: 'Not sure',
    heavyBleeding: 'NO',
    notes: 'Acute chest pain near Bandra station west',
    location: { lat: 19.0596, lng: 72.8295 },
    locationLabel: 'Bandra West, Mumbai',
    locationSource: 'GPS',
    channel: 'VOICE_108',
    allowSeparate: true,
  }, { actorType: 'DEMO_SEED', actorId: 'MUMBAI_108_SEED' })

  const alert2 = state.preAlerts.find((p) => p.emergencyId === ex2.emergency?.emergencyId)
  if (alert2) {
    alert2.status = 'SENT'
    alert2.response = null
    alert2.acknowledgementDeadlineAt = new Date(Date.now() + 180000).toISOString()
  }

  // Example 3: P1 Mass-Casualty Bus Collision near Sion Circle (awaiting Command Center MCI tagging & dispatch)
  await createOrMergeEmergency({
    clientReportId: 'demo-ex-sion-mci-000003',
    incidentType: 'ROAD_ACCIDENT',
    patientCount: 6,
    breathing: 'NO',
    responsiveness: 'Not responding',
    heavyBleeding: 'YES',
    notes: 'BEST bus & multi-car collision near Sion Circle',
    location: { lat: 19.039, lng: 72.8619 },
    locationLabel: 'Sion Circle, Mumbai',
    locationSource: 'OPERATOR_108_INTAKE',
    channel: 'VOICE_108',
    allowSeparate: true,
    skipAutoDispatch: true,
  }, { actorType: 'DEMO_SEED', actorId: 'MUMBAI_108_SEED' })

  audit('EXAMPLE_EMERGENCIES_SEEDED', null, 'SYSTEM', '3 Mumbai 108 example emergencies loaded')
  return state.emergencies
}

app.post('/api/admin/seed-examples', requireAuth, requireRole('ADMIN', 'COMMAND'), async (req, res) => {
  const seeded = await seedExampleEmergencies()
  io.to('staff').emit('state:updated', { serverTime: now() })
  return res.json({ ok: true, count: seeded.length, emergencies: seeded, provenance: 'SIMULATED' })
})

app.post('/api/admin/reset', requireAuth, requireRole('ADMIN', 'COMMAND'), async (req, res) => {
  state.hospitals = buildInitialHospitals()
  state.ambulances = buildInitialFleet()
  state.hazards = INITIAL_HAZARDS.map((h) => ({ ...h }))
  state.emergencies = []
  state.assignments = []
  state.preAlerts = []
  state.statusHistory = []
  state.auditLogs = []
  state.aiOversight = { suggestions: 0, agreedWithRules: 0, raisedPriority: 0, changedByDispatcher: 0 }
  if (req.body?.includeExamples) {
    await seedExampleEmergencies()
  }
  audit('DEMO_STATE_RESET', req.user, 'SYSTEM', 'Mumbai 108 session reset to initial seed state')
  io.to('staff').emit('state:updated', { serverTime: now(), reset: true })
  return res.json({ ok: true, count: state.emergencies.length, provenance: 'SIMULATED' })
})

app.post('/api/command/emergencies/:id/advisory', requireAuth, requireRole('COMMAND', 'ADMIN'), async (req, res) => {
  const emergency = state.emergencies.find((item) => item.emergencyId === req.params.id)
  if (!emergency) return res.status(404).json({ error: 'Emergency not found.' })
  state.aiOversight.suggestions += 1
  let advisory = {
    source: 'RULE_SUPPORT',
    suggestedLevel: emergency.priority.level,
    recommendation: emergency.priority.level === 'P1'
      ? 'Keep locked P1 Critical priority. Dispatch nearest ALS unit to a Trauma-capable Mumbai hospital and send ATMIST pre-alert.'
      : `Confirm ${emergency.priority.level} priority for ${emergency.patientCount} patient(s) in ${emergency.zone || 'Mumbai'}. Review ranked shortlist and flood detours before confirming.`,
    explanation: 'Deterministic advisory uses anonymized triage fields only (PII stripped). AI can suggest raising priority, never lowering it.',
    model: 'Deterministic Mumbai 108 Rule Support',
  }
  if (process.env.GROQ_API_KEY) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
          temperature: 0.2,
          max_tokens: 220,
          messages: [
            { role: 'system', content: 'You provide non-clinical operational decision support for a SIMULATED Mumbai 108 emergency demonstration. Never diagnose, never lower priority below rulePriority, never decide dispatch, and never infer missing facts. Reply concisely with a recommendation and suggested priority (same or higher only).' },
            { role: 'user', content: JSON.stringify({ incidentType: emergency.incidentType, patientCount: emergency.patientCount, breathing: emergency.breathing, responsiveness: emergency.responsiveness, heavyBleeding: emergency.heavyBleeding, rulePriority: emergency.priority.level, zone: emergency.zone }) },
          ],
        }),
        signal: AbortSignal.timeout(12000),
      })
      if (response.ok) {
        const result = await response.json()
        const text = result.choices && result.choices[0] ? result.choices[0].message.content : advisory.recommendation
        const suggestsRaise = emergency.priority.level !== 'P1' && /\bP1\b|escalate to P1/i.test(text)
        advisory = {
          source: 'GROQ_ADVISORY',
          suggestedLevel: suggestsRaise ? 'P1' : emergency.priority.level,
          recommendation: text,
          explanation: 'Groq advisory is read-only (PII stripped). Red-flag rules remain locked; humans decide.',
          model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
        }
        if (suggestsRaise) state.aiOversight.raisedPriority += 1
        else state.aiOversight.agreedWithRules += 1
      }
    } catch (error) {
      console.warn('Groq advisory unavailable; using local fallback:', error.message)
      state.aiOversight.agreedWithRules += 1
    }
  } else {
    state.aiOversight.agreedWithRules += 1
  }
  audit('AI_ADVISORY_REQUESTED', req.user, emergency.emergencyId, advisory.model)
  return res.json({ emergencyId: emergency.emergencyId, rulePriority: emergency.priority, advisory, provenance: 'SIMULATED' })
})

async function getRoute(start, end, hazards = state.hazards) {
  const hazardEval = evaluateRouteHazards(start, end, hazards)
  if (process.env.GRAPHHOPPER_API_KEY) {
    try {
      const url = new URL('https://graphhopper.com/api/1/route')
      url.searchParams.set('point', start.lat + ',' + start.lng)
      url.searchParams.append('point', end.lat + ',' + end.lng)
      url.searchParams.set('profile', 'car')
      url.searchParams.set('points_encoded', 'false')
      url.searchParams.set('key', process.env.GRAPHHOPPER_API_KEY)
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
      const payload = await response.json()
      const coordinates = payload.paths && payload.paths[0] && payload.paths[0].points && payload.paths[0].points.coordinates
      if (response.ok && coordinates && coordinates.length) {
        return {
          points: coordinates.map(([lng, lat]) => [lat, lng]),
          source: hazardEval.affected.length ? 'GRAPHHOPPER_FLOOD_ADJUSTED' : 'GRAPHHOPPER_OSM_ROUTE',
          durationSeconds: (payload.paths[0].time / 1000) + hazardEval.extraMinutes * 60,
          distanceMeters: payload.paths[0].distance,
          hazards: hazardEval.affected,
          etaDeltaMinutes: hazardEval.extraMinutes,
        }
      }
    } catch (error) {
      console.warn('GraphHopper route unavailable:', error.message)
    }
  }
  try {
    const osrmBase = (process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').replace(/\/$/, '')
    const response = await fetch(osrmBase + '/route/v1/driving/' + start.lng + ',' + start.lat + ';' + end.lng + ',' + end.lat + '?overview=full&geometries=geojson&steps=false', { signal: AbortSignal.timeout(5500) })
    const payload = await response.json()
    const route = payload.routes && payload.routes[0]
    if (response.ok && route && route.geometry && route.geometry.coordinates.length) {
      return {
        points: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
        source: hazardEval.affected.length ? 'OSRM_FLOOD_ADJUSTED' : 'OSRM_PUBLIC',
        durationSeconds: route.duration + hazardEval.extraMinutes * 60,
        distanceMeters: route.distance,
        hazards: hazardEval.affected,
        etaDeltaMinutes: hazardEval.extraMinutes,
      }
    }
  } catch (error) {
    console.warn('OSRM route unavailable; using labelled demo estimate:', error.message)
  }

  const points = []
  const count = 24
  const bypassSign = hazardEval.affected.length ? 1 : 0
  for (let index = 0; index <= count; index += 1) {
    const fraction = index / count
    const detour = Math.sin(fraction * Math.PI) * (0.004 + bypassSign * 0.008)
    points.push([
      start.lat + (end.lat - start.lat) * fraction + detour * (index % 2 || bypassSign ? 1 : -1),
      start.lng + (end.lng - start.lng) * fraction + detour,
    ])
  }
  return {
    points,
    source: hazardEval.affected.length ? 'SIMULATED_FLOOD_REROUTE' : 'SIMULATED_ROUTE',
    durationSeconds: distance(start, end) * 265 + hazardEval.extraMinutes * 60,
    distanceMeters: distance(start, end) * 1450,
    hazards: hazardEval.affected,
    etaDeltaMinutes: hazardEval.extraMinutes,
  }
}

async function roadEtas(sources, destination) {
  if (!sources.length) return []
  try {
    const coordinates = sources.concat([destination]).map((point) => point.lng + ',' + point.lat).join(';')
    const osrmBase = (process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').replace(/\/$/, '')
    const url = new URL(osrmBase + '/table/v1/driving/' + coordinates)
    url.searchParams.set('sources', sources.map((_item, index) => String(index)).join(';'))
    url.searchParams.set('destinations', String(sources.length))
    url.searchParams.set('annotations', 'duration')
    const response = await fetch(url, { signal: AbortSignal.timeout(5500) })
    const payload = await response.json()
    if (response.ok && payload.code === 'Ok' && payload.durations && payload.durations.length) {
      return payload.durations.map((row, index) => Number.isFinite(row[0]) ? { index, etaMinutes: Math.max(1, Math.ceil(row[0] / 60)), routeSource: 'OSRM_PUBLIC_TABLE' } : null).filter(Boolean)
    }
  } catch (error) {
    console.warn('OSRM ETA table unavailable; using labelled demo estimates:', error.message)
  }
  return sources.map((source, index) => ({
    index,
    etaMinutes: Math.max(2, Math.ceil(distance(source, destination) * 4.4)),
    routeSource: 'SIMULATED_DISTANCE_ESTIMATE',
  }))
}

async function chooseAmbulance(emergency, excluded = []) {
  let available = state.ambulances.filter((unit) => unit.status === 'AVAILABLE' && !excluded.includes(unit.unitCode) && unit.location && Number.isFinite(unit.location.lat) && Number.isFinite(unit.location.lng))
  if (!available.length) return []
  const requiresALS = emergency.priority.level === 'P1'
  const alsUnits = available.filter((unit) => unit.serviceLevel === 'ALS')
  if (requiresALS && alsUnits.length) available = alsUnits
  const ranks = await roadEtas(available.map((unit) => unit.location), emergency.location)
  return ranks
    .map((rank) => {
      const unit = available[rank.index]
      const haz = evaluateRouteHazards(unit.location, emergency.location, state.hazards)
      return { ...rank, etaMinutes: rank.etaMinutes + haz.extraMinutes, hazards: haz.affected, unit }
    })
    .sort((a, b) => a.etaMinutes - b.etaMinutes)
}

async function chooseHospital(emergency, excluded = []) {
  const eligible = state.hospitals.filter((h) => h.lat && h.lng && h.eligibleForEmergencyDispatch !== false && !excluded.includes(h.hospitalId))
  if (!eligible.length) return null
  const ranks = await roadEtas(eligible.map((h) => ({ lat: h.lat, lng: h.lng })), emergency.location)
  const etaMap = new Map()
  ranks.forEach((r) => etaMap.set(eligible[r.index].hospitalId, r))
  const { shortlist } = rankHospitalsForEmergency(emergency, state.hospitals, state.hazards, etaMap, excluded)
  return shortlist[0] || null
}

async function reserveCapacity(match) {
  const unit = match.hospital.units[match.unitName]
  if (!unit || unit.available < match.reservedCount) return false
  if (databaseMode === 'mongodb') {
    const availablePath = 'units.' + match.unitName + '.available'
    const reservedPath = 'units.' + match.unitName + '.reserved'
    const filter = { sourceId: match.hospital.hospitalId, [availablePath]: { $gte: match.reservedCount } }
    const result = await models.Hospital.updateOne(filter, { $inc: { [availablePath]: -match.reservedCount, [reservedPath]: match.reservedCount }, $set: { unitsUpdatedAt: now(), provenance: 'SIMULATED' } })
    if (!result.modifiedCount) return false
  }
  unit.available -= match.reservedCount
  unit.reserved = Number(unit.reserved || 0) + match.reservedCount
  match.hospital.unitsUpdatedAt = now()
  return true
}

async function matchAndReserveHospital(emergency, excluded = []) {
  const tried = [...excluded]
  while (true) {
    const match = await chooseHospital(emergency, tried)
    if (!match) return null
    if (await reserveCapacity(match)) return match
    tried.push(match.hospital.hospitalId)
  }
}

async function settleBedReservation(alert, outcome) {
  const bedAssignment = alert && alert.bedAssignment
  if (!bedAssignment || (bedAssignment.reservationStatus && bedAssignment.reservationStatus !== 'RESERVED')) return false
  const hospital = state.hospitals.find((item) => item.hospitalId === alert.hospitalId)
  const unit = hospital && hospital.units[bedAssignment.unit]
  if (!unit) return false
  const count = Math.max(1, Number(bedAssignment.count) || 1)
  unit.reserved = Math.max(0, Number(unit.reserved || 0) - count)
  if (outcome === 'OCCUPIED') {
    unit.occupied = Number(unit.occupied || 0) + count
    bedAssignment.reservationStatus = 'OCCUPIED'
    alert.bedReservationStatus = 'OCCUPIED'
  } else {
    unit.available = Math.min(Number(unit.capacity || 0) - Number(unit.occupied || 0) - unit.reserved, Number(unit.available || 0) + count)
    bedAssignment.reservationStatus = 'RELEASED'
    alert.bedReservationStatus = 'RELEASED'
  }
  hospital.unitsUpdatedAt = now()
  alert.bedAssignment = bedAssignment
  await persistHospital(hospital)
  const emergency = state.emergencies.find((item) => item.emergencyId === alert.emergencyId)
  if (emergency && emergency.hospitalId === alert.hospitalId && emergency.bedRequirement) {
    emergency.bedRequirement.reservationStatus = outcome === 'OCCUPIED' ? 'OCCUPIED_SIMULATED' : 'RELEASED_SIMULATED'
    emergency.updatedAt = now()
    await persist(models.Emergency, 'emergencyId', emergency)
  }
  await persist(models.HospitalPreAlert, 'preAlertId', alert)
  audit('HOSPITAL_BED_RESERVATION_' + outcome, null, alert.preAlertId)
  return true
}

async function claimAmbulance(candidates, reservationId) {
  for (const candidate of candidates) {
    const unit = candidate.unit
    if (!unit || unit.status !== 'AVAILABLE') continue
    unit.status = 'RESERVING'
    unit.activeAssignmentId = 'RESERVING-' + reservationId
    return candidate
  }
  return null
}

async function releaseProvisionalAmbulance(unit, reservationId) {
  if (!unit || unit.status !== 'RESERVING' || unit.activeAssignmentId !== 'RESERVING-' + reservationId) return false
  unit.status = 'AVAILABLE'
  unit.activeAssignmentId = null
  return true
}

async function autoCoordinate(emergency, actor) {
  const units = await chooseAmbulance(emergency)
  const selectedUnit = await claimAmbulance(units, emergency.emergencyId)
  let hospitalMatch = null
  if (selectedUnit) {
    try {
      hospitalMatch = await matchAndReserveHospital(emergency)
    } catch (error) {
      await releaseProvisionalAmbulance(selectedUnit.unit, emergency.emergencyId)
      throw error
    }
  }
  if (hospitalMatch && selectedUnit) {
    emergency.hospitalId = hospitalMatch.hospital.hospitalId
    emergency.hospitalIds = [hospitalMatch.hospital.hospitalId]
    emergency.bedRequirement = { unit: hospitalMatch.unitName, count: hospitalMatch.reservedCount, reservationStatus: 'RESERVED_SIMULATED' }
    const routeToHospital = await getRoute(emergency.location, hospitalMatch.hospital, state.hazards)
    const alert = {
      preAlertId: makeId('PA'),
      emergencyId: emergency.emergencyId,
      hospitalId: hospitalMatch.hospital.hospitalId,
      unitCode: selectedUnit.unit.unitCode,
      priority: emergency.priority.level,
      patientCount: emergency.patientCount,
      etaMinutes: Math.max(1, hospitalMatch.etaMinutes),
      etaRange: hospitalMatch.etaRange,
      status: process.env.DEMO_AUTOPILOT !== 'false' && hospitalMatch.hospital.acceptance === 'ACCEPTING' ? 'AUTO_ACCEPTED' : 'SENT',
      acknowledgementDeadlineAt: new Date(Date.now() + 120000).toISOString(),
      bedReservation: emergency.bedRequirement,
      bedAssignment: { unit: hospitalMatch.unitName, bedLabel: 'SIM-' + hospitalMatch.unitName.toUpperCase() + '-' + randomInt(1, 99), count: hospitalMatch.reservedCount, reservationStatus: 'RESERVED', assignedAt: now() },
      atmist: buildAtmistSummary(emergency, routeToHospital),
      response: process.env.DEMO_AUTOPILOT !== 'false' && hospitalMatch.hospital.acceptance === 'ACCEPTING' ? { decision: 'AUTO_ACCEPTED', respondedBy: 'SIMULATED_CAPACITY_FEED', respondedAt: now(), provenance: 'SIMULATED' } : null,
      route: routeToHospital.points,
      routeSource: routeToHospital.source,
      createdAt: now(),
      provenance: 'SIMULATED',
    }
    state.preAlerts.unshift(alert)
    await persist(models.HospitalPreAlert, 'preAlertId', alert)
    audit('AUTOMATIC_BED_RESERVED', actor, alert.preAlertId, hospitalMatch.unitName + ':' + hospitalMatch.reservedCount)
    io.to('hospital:' + hospitalMatch.hospital.hospitalId).emit('hospital:prealert', { preAlertId: alert.preAlertId, emergencyId: emergency.emergencyId })
  }
  if (!selectedUnit) {
    statusEvent(emergency, 'NO_AMBULANCE_AVAILABLE', 'AUTOPILOT', 'MATCH_ENGINE', 'No fresh eligible demo unit was available.')
    emergency.nextCoordinationRetryAt = Date.now() + 15000
    audit('AUTO_DISPATCH_NO_UNIT', actor, emergency.emergencyId)
    emitUpdate(emergency)
    return { assigned: false, reason: 'No eligible ambulance is available.', provenance: 'SIMULATED' }
  }
  const unit = selectedUnit.unit
  const route = await getRoute(unit.location, emergency.location, state.hazards)
  const etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
  const assignment = {
    assignmentId: makeId('DSP'),
    emergencyId: emergency.emergencyId,
    unitCode: unit.unitCode,
    hospitalId: emergency.hospitalId || null,
    decision: 'OFFERED',
    etaMinutes,
    etaRange: [Math.max(1, etaMinutes - 1), etaMinutes + 2 + (route.hazards.length ? 3 : 0)],
    route: route.points,
    routeSource: route.source,
    hazards: route.hazards,
    routeDurationSeconds: route.durationSeconds,
    routeCalculatedAt: now(),
    routeOrigin: unit.location,
    routeEtaSource: selectedUnit.routeSource,
    fallbackUnitCodes: units.filter((item) => item !== selectedUnit && item.unit.status === 'AVAILABLE').map((item) => item.unit.unitCode),
    attempt: 1,
    offeredAt: now(),
    acknowledgementDeadlineAt: new Date(Date.now() + 60000).toISOString(),
    provenance: 'SIMULATED',
    createdAt: now(),
  }
  state.assignments.unshift(assignment)
  emergency.currentAssignmentId = assignment.assignmentId
  emergency.status = 'ASSIGNED'
  emergency.hospitalSearchPending = !hospitalMatch
  emergency.nextCoordinationRetryAt = hospitalMatch ? null : Date.now() + 15000
  emergency.updatedAt = now()
  unit.status = 'ASSIGNED'
  unit.activeAssignmentId = assignment.assignmentId
  unit.route = route.points
  unit.routeSource = route.source
  unit.progress = 0
  unit.demoJourneyStage = 'TO_SCENE'
  const event = { eventId: makeId('EVT'), emergencyId: emergency.emergencyId, fromStatus: 'RULE_PRIORITIZED', toStatus: emergency.status, actorType: 'AUTOPILOT', actorId: 'MATCH_ENGINE', reason: 'Nearest eligible Mumbai 108 unit selected by routed ETA.', occurredAt: now(), provenance: 'SIMULATED' }
  state.statusHistory.unshift(event)
  await Promise.all([persist(models.DispatchAssignment, 'assignmentId', assignment), persist(models.Ambulance, 'unitCode', unit), persist(models.Emergency, 'emergencyId', emergency), persist(models.EmergencyStatusHistory, 'eventId', event)])
  audit('AUTOMATIC_AMBULANCE_DISPATCH', actor, assignment.assignmentId, etaMinutes + ' minute ETA via ' + selectedUnit.routeSource)
  io.to('crew:' + unit.unitCode).emit('assignment:offered', { assignmentId: assignment.assignmentId, emergencyId: emergency.emergencyId, automatic: true })
  emitUpdate(emergency)
  return { assigned: true, unitCode: unit.unitCode, etaMinutes, etaRange: assignment.etaRange, priority: emergency.priority, hospitalId: emergency.hospitalId, fallbackUnitCodes: assignment.fallbackUnitCodes, bedStatus: emergency.bedRequirement ? 'RESERVED_SIMULATED' : 'NO_ELIGIBLE_BED', routeSource: selectedUnit.routeSource, automatic: true, acknowledgementPending: true, provenance: 'SIMULATED' }
}

async function dispatchBackup(emergency, previousAssignment, reason) {
  const previousStatus = emergency.status
  if (previousAssignment) {
    previousAssignment.decision = reason === 'ack-timeout' ? 'TIMED_OUT' : 'REJECTED'
    previousAssignment.closedAt = now()
    const oldUnit = state.ambulances.find((item) => item.unitCode === previousAssignment.unitCode)
    if (oldUnit) {
      oldUnit.status = 'AVAILABLE'
      oldUnit.activeAssignmentId = null
      oldUnit.route = []
      oldUnit.progress = 0
      await persist(models.Ambulance, 'unitCode', oldUnit)
    }
  }
  const attempted = state.assignments.filter((item) => item.emergencyId === emergency.emergencyId).map((item) => item.unitCode)
  const claimId = makeId('CLAIM')
  const candidate = await claimAmbulance(await chooseAmbulance(emergency, attempted), claimId)
  if (!candidate) {
    emergency.currentAssignmentId = null
    statusEvent(emergency, 'NO_AMBULANCE_AVAILABLE', 'AUTOPILOT', 'FALLBACK_ENGINE', 'No backup unit acknowledged or remained available.')
    audit('AUTOMATIC_DISPATCH_EXHAUSTED', null, emergency.emergencyId, reason)
    emitUpdate(emergency)
    return null
  }
  const unit = candidate.unit
  const route = await getRoute(unit.location, emergency.location, state.hazards)
  const etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
  const assignment = {
    assignmentId: makeId('DSP'),
    emergencyId: emergency.emergencyId,
    unitCode: unit.unitCode,
    hospitalId: emergency.hospitalId || null,
    decision: 'OFFERED',
    etaMinutes,
    etaRange: [Math.max(1, etaMinutes - 1), etaMinutes + 2 + (route.hazards.length ? 3 : 0)],
    route: route.points,
    routeSource: route.source,
    hazards: route.hazards,
    routeDurationSeconds: route.durationSeconds,
    routeEtaSource: candidate.routeSource,
    routeCalculatedAt: now(),
    routeOrigin: unit.location,
    attempt: attempted.length + 1,
    fallbackReason: reason,
    offeredAt: now(),
    acknowledgementDeadlineAt: new Date(Date.now() + 60000).toISOString(),
    provenance: 'SIMULATED',
    createdAt: now(),
  }
  state.assignments.unshift(assignment)
  emergency.currentAssignmentId = assignment.assignmentId
  emergency.status = 'ASSIGNED'
  emergency.updatedAt = now()
  unit.status = 'ASSIGNED'
  unit.activeAssignmentId = assignment.assignmentId
  unit.route = route.points
  unit.routeSource = route.source
  unit.progress = 0
  unit.demoJourneyStage = 'TO_SCENE'
  const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && ['SENT', 'AUTO_ACCEPTED', 'ACCEPTED'].includes(item.status))
  if (alert) alert.unitCode = unit.unitCode
  const event = { eventId: makeId('EVT'), emergencyId: emergency.emergencyId, fromStatus: previousStatus, toStatus: emergency.status, actorType: 'AUTOPILOT', actorId: 'FALLBACK_ENGINE', reason: 'Backup unit dispatched: ' + reason, occurredAt: now(), provenance: 'SIMULATED' }
  state.statusHistory.unshift(event)
  await Promise.all([persist(models.DispatchAssignment, 'assignmentId', assignment), persist(models.Ambulance, 'unitCode', unit), persist(models.Emergency, 'emergencyId', emergency), persist(models.EmergencyStatusHistory, 'eventId', event)])
  if (previousAssignment) await persist(models.DispatchAssignment, 'assignmentId', previousAssignment)
  if (alert) await persist(models.HospitalPreAlert, 'preAlertId', alert)
  audit('AUTOMATIC_BACKUP_DISPATCH', null, assignment.assignmentId, reason)
  io.to('crew:' + unit.unitCode).emit('assignment:offered', { assignmentId: assignment.assignmentId, emergencyId: emergency.emergencyId, automatic: true, fallback: true })
  emitUpdate(emergency)
  return assignment
}

async function hospitalFallback(emergency, previousAlert, reason) {
  let fromHospitalName = null
  if (previousAlert) {
    previousAlert.status = reason === 'response-timeout' ? 'TIMED_OUT' : 'REDIRECTED'
    previousAlert.closedAt = now()
    const oldHospital = state.hospitals.find((item) => item.hospitalId === previousAlert.hospitalId)
    fromHospitalName = oldHospital ? oldHospital.name : previousAlert.hospitalId
    if (oldHospital && previousAlert.bedAssignment && !previousAlert.arrivalConfirmedAt) {
      await settleBedReservation(previousAlert, 'RELEASED')
    }
    if (emergency.hospitalId === previousAlert.hospitalId) {
      emergency.hospitalId = null
      emergency.bedRequirement = null
    }
    const activeAssignment = state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
    if (activeAssignment?.hospitalId === previousAlert.hospitalId) {
      activeAssignment.hospitalId = null
      await persist(models.DispatchAssignment, 'assignmentId', activeAssignment)
    }
    await persist(models.HospitalPreAlert, 'preAlertId', previousAlert)
  }
  const excluded = state.preAlerts.filter((item) => item.emergencyId === emergency.emergencyId).map((item) => item.hospitalId)
  const match = await matchAndReserveHospital(emergency, excluded)
  if (!match) {
    emergency.hospitalSearchPending = true
    if (!['ASSIGNED', 'EN_ROUTE', 'AT_SCENE', 'HOSPITAL_SEARCHING'].includes(emergency.status)) {
      statusEvent(emergency, 'HOSPITAL_SEARCHING', 'AUTOPILOT', 'HOSPITAL_MATCHER', 'No alternate eligible demo bed is available.')
    } else {
      emergency.updatedAt = now()
      await persist(models.Emergency, 'emergencyId', emergency)
    }
    emergency.nextCoordinationRetryAt = Date.now() + 15000
    audit('AUTOMATIC_HOSPITAL_SEARCH_EXHAUSTED', null, emergency.emergencyId, reason)
    emitUpdate(emergency)
    return null
  }
  emergency.hospitalId = match.hospital.hospitalId
  emergency.hospitalIds = [...(emergency.hospitalIds || []), match.hospital.hospitalId]
  emergency.bedRequirement = { unit: match.unitName, count: match.reservedCount, reservationStatus: 'RESERVED_SIMULATED' }
  emergency.hospitalSearchPending = false
  emergency.nextCoordinationRetryAt = null
  emergency.redirectHistory = [
    ...(emergency.redirectHistory || []),
    { fromHospitalName, toHospitalName: match.hospital.name, reason, occurredAt: now(), notifiedOldHospital: true, notifiedNewHospital: true, notifiedFamily: true },
  ]

  const assignment = state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
  let routeToHospital = await getRoute(emergency.location, match.hospital, state.hazards)
  if (assignment) {
    assignment.hospitalId = match.hospital.hospitalId
    const ambulance = state.ambulances.find((item) => item.unitCode === assignment.unitCode)
    if (ambulance && ['PICKED_UP', 'AT_HOSPITAL', 'HOSPITAL_SEARCHING'].includes(emergency.status)) {
      const wasAtScene = ambulance.demoJourneyStage === 'AT_SCENE'
      routeToHospital = await getRoute(ambulance.location, match.hospital, state.hazards)
      ambulance.route = routeToHospital.points
      ambulance.progress = 0
      ambulance.demoJourneyStage = 'TO_HOSPITAL'
      assignment.route = routeToHospital.points
      assignment.routeSource = routeToHospital.source
      assignment.hazards = routeToHospital.hazards
      assignment.routeDurationSeconds = routeToHospital.durationSeconds
      assignment.routeCalculatedAt = now()
      assignment.routeOrigin = ambulance.location
      assignment.etaMinutes = Math.max(1, Math.ceil(routeToHospital.durationSeconds / 60))
      if (emergency.status === 'HOSPITAL_SEARCHING') statusEvent(emergency, wasAtScene ? 'AT_SCENE' : 'PICKED_UP', 'AUTOPILOT', 'HOSPITAL_MATCHER', 'Alternate receiving bed reserved; ambulance rerouted.')
    }
  }
  const automaticAccept = process.env.DEMO_AUTOPILOT !== 'false' && match.hospital.acceptance === 'ACCEPTING'
  const alert = {
    preAlertId: makeId('PA'),
    emergencyId: emergency.emergencyId,
    hospitalId: match.hospital.hospitalId,
    unitCode: assignment ? assignment.unitCode : null,
    priority: emergency.priority.level,
    patientCount: emergency.patientCount,
    etaMinutes: match.etaMinutes,
    etaRange: match.etaRange,
    status: automaticAccept ? 'AUTO_ACCEPTED' : 'SENT',
    acknowledgementDeadlineAt: new Date(Date.now() + 120000).toISOString(),
    bedAssignment: { unit: match.unitName, bedLabel: 'SIM-' + match.unitName.toUpperCase() + '-' + randomInt(1, 99), count: match.reservedCount, reservationStatus: 'RESERVED', assignedAt: now() },
    atmist: buildAtmistSummary(emergency, routeToHospital),
    response: automaticAccept ? { decision: 'AUTO_ACCEPTED', respondedBy: 'SIMULATED_CAPACITY_FEED', respondedAt: now(), provenance: 'SIMULATED' } : null,
    createdAt: now(),
    provenance: 'SIMULATED',
  }
  state.preAlerts.unshift(alert)
  await Promise.all([persist(models.HospitalPreAlert, 'preAlertId', alert), persist(models.Emergency, 'emergencyId', emergency), ...(assignment ? [persist(models.DispatchAssignment, 'assignmentId', assignment)] : [])])
  audit('HOSPITAL_REDIRECT_AND_ESCALATION', null, alert.preAlertId, `${fromHospitalName || 'Prior'} -> ${match.hospital.name} (${reason})`)
  if (previousAlert) io.to('hospital:' + previousAlert.hospitalId).emit('hospital:prealert', { preAlertId: previousAlert.preAlertId, redirected: true })
  io.to('hospital:' + match.hospital.hospitalId).emit('hospital:prealert', { preAlertId: alert.preAlertId, emergencyId: emergency.emergencyId })
  emitUpdate(emergency)
  return alert
}

app.use((error, _req, res, _next) => {
  console.error('API request failed:', error.message)
  return res.status(500).json({ error: 'The request could not be completed.' })
})

async function connectDatabase() {
  if (!process.env.MONGODB_URI) {
    console.warn('MONGODB_URI is not configured; running the functional in-memory demo.')
    return
  }
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 7000 })
    databaseMode = 'mongodb'
    await restorePersistedState()
    console.log('MongoDB connected; demo records use the configured database.')
  } catch (error) {
    databaseMode = 'memory-demo'
    console.warn('MongoDB unavailable; demo remains usable in memory: ' + error.message)
  }
}

let automationTickRunning = false
async function runAutomationTick() {
  if (automationTickRunning) return
  automationTickRunning = true
  try {
    const timestamp = Date.now()
    for (const assignment of [...state.assignments]) {
      if (assignment.decision === 'OFFERED' && new Date(assignment.acknowledgementDeadlineAt).getTime() <= timestamp) {
        const emergency = state.emergencies.find((item) => item.emergencyId === assignment.emergencyId)
        if (emergency && emergency.currentAssignmentId === assignment.assignmentId) await dispatchBackup(emergency, assignment, 'ack-timeout')
      }
    }
    for (const alert of [...state.preAlerts]) {
      if (alert.status === 'SENT' && new Date(alert.acknowledgementDeadlineAt).getTime() <= timestamp) {
        const emergency = state.emergencies.find((item) => item.emergencyId === alert.emergencyId)
        if (emergency && emergency.hospitalId === alert.hospitalId) {
          audit('HOSPITAL_TIMEOUT_ESCALATED_SMS_IVR', null, alert.preAlertId, 'Hospital ack timed out; SMS/IVR escalation & fallback warmed')
          await hospitalFallback(emergency, alert, 'response-timeout')
        }
      }
    }
    if (process.env.DEMO_AUTOPILOT !== 'false') {
      for (const emergency of state.emergencies) {
        if (emergency.nextCoordinationRetryAt > timestamp) continue
        if (emergency.status === 'NO_AMBULANCE_AVAILABLE' && !emergency.currentAssignmentId) {
          emergency.nextCoordinationRetryAt = timestamp + 15000
          await autoCoordinate(emergency, { actorType: 'AUTOPILOT', actorId: 'MATCH_RETRY' })
        } else if (emergency.status === 'HOSPITAL_SEARCHING' || (emergency.hospitalSearchPending && !emergency.hospitalId)) {
          emergency.nextCoordinationRetryAt = timestamp + 15000
          await hospitalFallback(emergency, null, 'capacity-recheck')
        }
      }
      for (const emergency of state.emergencies) {
        const assignment = state.assignments.find((item) => item.assignmentId === emergency.currentAssignmentId)
        const unit = assignment && state.ambulances.find((item) => item.unitCode === assignment.unitCode)
        if (!assignment || !unit || unit.locationProvenance === 'DEVICE_GPS') continue
        if ((emergency.status === 'EN_ROUTE' || emergency.status === 'PICKED_UP') && unit.route && unit.route.length > 1) {
          unit.progress = Math.min(1, (unit.progress || 0) + 0.08)
          assignment.etaMinutes = Math.max(1, Math.ceil(Number(assignment.routeDurationSeconds || assignment.etaMinutes * 60) * (1 - unit.progress) / 60))
          const index = Math.min(unit.route.length - 1, Math.floor(unit.progress * (unit.route.length - 1)))
          const [lat, lng] = unit.route[index]
          unit.location = { lat, lng }
          unit.locationUpdatedAt = now()
          unit.locationProvenance = 'SIMULATED_AUTOPILOT'
          if (unit.progress >= 1 && emergency.status === 'EN_ROUTE' && unit.demoJourneyStage === 'TO_SCENE') {
            unit.status = 'AT_SCENE'
            unit.sceneReachedAt = timestamp
            unit.route = []
            unit.progress = 0
            unit.demoJourneyStage = 'AT_SCENE'
            statusEvent(emergency, 'AT_SCENE', 'AUTOPILOT', unit.unitCode, 'Simulated unit reached the incident.')
            audit('AUTOMATIC_SCENE_ARRIVAL', null, emergency.emergencyId)
          } else if (unit.progress >= 1 && emergency.status === 'PICKED_UP' && unit.demoJourneyStage === 'TO_HOSPITAL') {
            unit.status = 'AT_HOSPITAL'
            unit.hospitalReachedAt = timestamp
            unit.route = []
            unit.progress = 0
            statusEvent(emergency, 'AT_HOSPITAL', 'AUTOPILOT', unit.unitCode, 'Simulated unit reached the receiving hospital.')
            const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status))
            if (alert && !alert.arrivalConfirmedAt) { alert.arrivalConfirmedAt = now(); await settleBedReservation(alert, 'OCCUPIED') }
            audit('AUTOMATIC_HOSPITAL_ARRIVAL', null, emergency.emergencyId)
          }
          void persist(models.Ambulance, 'unitCode', unit)
        }
        if (emergency.status === 'AT_SCENE' && unit.sceneReachedAt && timestamp - unit.sceneReachedAt >= 6000) {
          const hospital = state.hospitals.find((item) => item.hospitalId === emergency.hospitalId)
          if (!hospital) {
            if (!emergency.hospitalSearchPending || emergency.nextCoordinationRetryAt <= timestamp) await hospitalFallback(emergency, null, 'no-receiving-hospital')
            continue
          }
          const route = await getRoute(unit.location, hospital, state.hazards)
          unit.route = route.points; unit.progress = 0; unit.demoJourneyStage = 'TO_HOSPITAL'; unit.status = 'EN_ROUTE'
          assignment.route = route.points; assignment.routeSource = route.source; assignment.hazards = route.hazards; assignment.routeDurationSeconds = route.durationSeconds; assignment.routeCalculatedAt = now(); assignment.routeOrigin = unit.location
          assignment.etaMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60))
          statusEvent(emergency, 'PICKED_UP', 'AUTOPILOT', unit.unitCode, 'Simulated crew confirmed patient pickup.')
          audit('AUTOMATIC_PATIENT_PICKUP', null, emergency.emergencyId)
          await Promise.all([persist(models.Ambulance, 'unitCode', unit), persist(models.DispatchAssignment, 'assignmentId', assignment)])
        }
        if (emergency.status === 'AT_HOSPITAL' && unit.hospitalReachedAt && timestamp - unit.hospitalReachedAt >= 7000) {
          statusEvent(emergency, 'HANDOVER_CONFIRMED', 'AUTOPILOT', unit.unitCode, 'Simulated patient handover completed.')
          assignment.decision = 'COMPLETED'; assignment.completedAt = now()
          unit.status = 'AVAILABLE'; unit.activeAssignmentId = null; unit.route = []; unit.progress = 0; unit.demoJourneyStage = null
          const alert = state.preAlerts.find((item) => item.emergencyId === emergency.emergencyId && item.hospitalId === emergency.hospitalId && !['DECLINED', 'TIMED_OUT', 'REDIRECTED'].includes(item.status))
          if (alert) { alert.handoverAt = now(); void persist(models.HospitalPreAlert, 'preAlertId', alert) }
          await Promise.all([persist(models.Ambulance, 'unitCode', unit), persist(models.DispatchAssignment, 'assignmentId', assignment)])
          audit('AUTOMATIC_PATIENT_HANDOVER', null, emergency.emergencyId)
          emitUpdate(emergency)
        }
      }
    }
  } catch (error) {
    console.error('Autopilot update warning:', error.message)
  } finally {
    automationTickRunning = false
  }
}

setInterval(() => {
  void runAutomationTick()
  io.to('staff').emit('state:tick', {
    ambulances: state.ambulances,
    hospitals: state.hospitals,
    hazards: state.hazards,
    emergencies: state.emergencies,
    assignments: state.assignments,
    preAlerts: state.preAlerts,
    serverTime: now(),
    provenance: 'SIMULATED',
  })
  for (const emergency of state.emergencies) {
    const view = publicView(emergency)
    io.to('emergency:' + emergency.emergencyId).emit('public:tracking', view)
    publicTracking.to('emergency:' + emergency.emergencyId).emit('public:tracking', view)
  }
}, 3500)

const frontendDist = path.resolve(__dirname, '../../Frontend/dist')
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist))
  app.get(/.*/, (req, res, next) => req.path.startsWith('/api/') ? next() : res.sendFile(path.join(frontendDist, 'index.html')))
}

async function start() {
  await connectDatabase()
  if (process.env.SEED_EXAMPLES !== 'false') {
    await seedExampleEmergencies()
  }
  httpServer.listen(PORT, () => console.log('Golden Hour Mumbai 108 API listening on http://localhost:' + PORT + ' (' + databaseMode + ')'))
}

start()
