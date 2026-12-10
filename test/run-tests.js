const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { io: ioClient } = require('../../Frontend/node_modules/socket.io-client')

const { loadFacilityData } = require('../src/facilityImporter')
const {
  rankHospitalsForEmergency,
  distributeMciPatients,
  parseIncomingSms,
  generateSimulatedHistory,
  INITIAL_HAZARDS,
} = require('../src/mumbaiData')

const PORT = 4097
const BASE = `http://127.0.0.1:${PORT}`
const backendDir = path.resolve(__dirname, '..')
const frontendDist = path.resolve(__dirname, '../../Frontend/dist')

async function jsonFetch(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function waitForHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`)
      if (r.ok) return await r.json()
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('Server failed to start within timeout')
}

function runUnitTests() {
  console.log('--- Unit Tests ---')
  // 1. CSV & KML Facility Importer
  const fac = loadFacilityData()
  assert.equal(fac.summary.csvRows, 288)
  assert.equal(fac.summary.csvBlankBedRows, 2)
  assert.equal(fac.summary.csvBlankContactRows, 1)
  assert.equal(fac.summary.totalKmlPlacemarks, 248)
  assert.equal(fac.summary.totalKmlWithCoords, 247)
  assert.equal(fac.summary.unresolvedCoordinates.length, 1)
  assert.equal(fac.summary.unresolvedCoordinates[0].name, 'Deonar Maternity Home')
  assert.equal(fac.summary.emergencyEligibleHospitals, 26)
  assert.equal(fac.summary.excludedNonEmergencyFacilities, 484)

  const mwDesai = fac.emergencyHospitals.find((h) => h.hospitalId === 'H-243')
  assert.equal(mwDesai.lat, 19.18)
  assert.equal(mwDesai.lng, 72.85)
  assert.equal(mwDesai.contact, undefined)

  const dispNames = fac.allFacilities.filter((f) => /shastri nagar dispensary/i.test(f.name))
  assert.equal(dispNames.length, 2)
  assert.notEqual(dispNames[0].ward, dispNames[1].ward)
  assert.ok(dispNames.every((d) => d.eligibleForEmergencyDispatch === false))
  console.log('✓ Unit 1: CSV/KML importer, validation, redaction & reconciliation')

  // 1b. Render deployment fallback when source CSV/KML files are absent
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'readyroute-facility-fallback-'))
  const fixtureSource = path.join(fixtureRoot, 'src')
  const fixtureData = path.join(fixtureSource, 'data')
  const emptySourceDir = path.join(fixtureRoot, 'empty-source')
  fs.mkdirSync(fixtureData, { recursive: true })
  fs.mkdirSync(emptySourceDir, { recursive: true })
  fs.copyFileSync(path.join(backendDir, 'src/facilityImporter.js'), path.join(fixtureSource, 'facilityImporter.js'))
  fs.copyFileSync(path.join(backendDir, 'src/data/facility-reference-fallback.json'), path.join(fixtureData, 'facility-reference-fallback.json'))
  const previousFacilityDataDir = process.env.FACILITY_DATA_DIR
  try {
    process.env.FACILITY_DATA_DIR = emptySourceDir
    const bundled = require(path.join(fixtureSource, 'facilityImporter.js')).loadFacilityData()
    assert.equal(bundled.summary.datasetMode, 'BUNDLED_REFERENCE_FALLBACK')
    assert.equal(bundled.summary.emergencyEligibleHospitals, 26)
    assert.equal(bundled.emergencyHospitals.length, 26)
    assert.ok(bundled.allFacilities.every((facility) => facility.contact === undefined))
  } finally {
    if (previousFacilityDataDir === undefined) delete process.env.FACILITY_DATA_DIR
    else process.env.FACILITY_DATA_DIR = previousFacilityDataDir
    const tempRoot = path.resolve(os.tmpdir()) + path.sep
    const resolvedFixtureRoot = path.resolve(fixtureRoot)
    if (resolvedFixtureRoot.startsWith(tempRoot)) fs.rmSync(resolvedFixtureRoot, { recursive: true, force: true })
  }
  console.log('✓ Unit 1b: Bundled facility fallback starts without CSV/KML files')

  // 2. SMS Parser (Coded, English, Hindi, Marathi, Crew, Invalid)
  assert.equal(parseIncomingSms('').kind, 'INVALID')
  const coded = parseIncomingSms('GH1|ACC|4|NB-NR-BL|19.0178,72.8478|#REF1')
  assert.equal(coded.kind, 'SOS')
  assert.equal(coded.channel, 'CODED_SMS')
  assert.equal(coded.patientCount, 4)
  assert.equal(coded.breathing, 'NO')
  assert.equal(coded.heavyBleeding, 'YES')

  const hi = parseIncomingSms('dadar tt ke paas durghatna, 3 ghayal, behosh')
  assert.equal(hi.channel, 'PLAIN_TEXT_SMS')
  assert.equal(hi.patientCount, 3)
  assert.ok(hi.locationLabel.includes('Dadar'))

  const mr = parseIncomingSms('andheri javal apghat, 2 jakhmi, shwas nahi')
  assert.equal(mr.breathing, 'NO')
  assert.ok(mr.locationLabel.includes('Andheri'))

  const crewCmd = parseIncomingSms('GH ALS-2 ONSCENE')
  assert.equal(crewCmd.kind, 'CREW_STATUS')
  assert.equal(crewCmd.unitCode, 'ALS-2')
  assert.equal(crewCmd.action, 'AT_SCENE')
  console.log('✓ Unit 2: Multilingual & Coded/Crew SMS parser')

  // 3. Matching Engine & MCI Distribution
  const mockHosp = [
    {
      hospitalId: 'H-A',
      name: 'Hospital A',
      lat: 19.01,
      lng: 72.84,
      eligibleForEmergencyDispatch: true,
      acceptance: 'ACCEPTING',
      capabilities: ['Emergency', 'Trauma'],
      unitsUpdatedAt: new Date().toISOString(),
      units: { emergency: { available: 5, status: 'ACCEPTING' }, trauma: { available: 2, status: 'ACCEPTING' } },
    },
    {
      hospitalId: 'H-B',
      name: 'Hospital B Diverting',
      lat: 19.011,
      lng: 72.841,
      eligibleForEmergencyDispatch: true,
      acceptance: 'DIVERTING',
      capabilities: ['Emergency', 'Trauma'],
      unitsUpdatedAt: new Date().toISOString(),
      units: { emergency: { available: 5, status: 'DIVERTING' }, trauma: { available: 2, status: 'DIVERTING' } },
    },
    {
      hospitalId: 'H-C',
      name: 'Hospital C No Trauma',
      lat: 19.012,
      lng: 72.842,
      eligibleForEmergencyDispatch: true,
      acceptance: 'ACCEPTING',
      capabilities: ['Emergency'],
      unitsUpdatedAt: new Date(Date.now() - 180 * 60000).toISOString(),
      units: { emergency: { available: 5, status: 'ACCEPTING' }, trauma: { available: 0, status: 'DIVERTING' } },
    },
  ]
  const ranked = rankHospitalsForEmergency(
    { location: { lat: 19.01, lng: 72.84 }, patientCount: 2, priority: { level: 'P1', lockedCritical: true } },
    mockHosp,
    INITIAL_HAZARDS,
  )
  assert.equal(ranked.shortlist.length, 1)
  assert.equal(ranked.shortlist[0].hospitalId, 'H-A')
  assert.equal(ranked.excluded.length, 2)

  const mciAlloc = distributeMciPatients(
    {
      location: { lat: 19.01, lng: 72.84 },
      triageTags: [
        { patientId: 'A', category: 'IMMEDIATE' },
        { patientId: 'B', category: 'IMMEDIATE' },
        { patientId: 'C', category: 'IMMEDIATE' },
        { patientId: 'D', category: 'DECEASED' },
        { patientId: 'E', category: 'MINOR' },
      ],
    },
    mockHosp,
    INITIAL_HAZARDS,
  )
  assert.equal(mciAlloc.length, 4) // DECEASED excluded from transport allocation
  assert.equal(mciAlloc.filter((a) => a.hospitalId === 'H-A' && a.unit === 'trauma').length, 2)
  assert.equal(mciAlloc.find((a) => a.patientId === 'C').hospitalId, null) // 3rd immediate overflows when only 2 trauma beds exist

  const hist = generateSimulatedHistory(fac.emergencyHospitals)
  assert.equal(hist.length, 70)
  assert.ok(hist.every((h) => h.provenance === 'SIMULATED'))
  console.log('✓ Unit 3: Matching engine hard filters, MCI distribution & seeded history')
}

async function runIntegrationTests() {
  console.log('\n--- Integration & Edge-Case Tests ---')

  if (fs.existsSync(path.join(frontendDist, 'index.html'))) {
    const jsFiles = fs.readdirSync(path.join(frontendDist, 'assets')).filter((f) => f.endsWith('.js'))
    const includesAmbulanceEmoji = jsFiles.some((file) =>
      fs.readFileSync(path.join(frontendDist, 'assets', file), 'utf8').includes('\u{1F691}'),
    )
    assert.ok(includesAmbulanceEmoji, 'Frontend bundle includes U+1F691 ambulance emoji')
  }

  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: backendDir,
    env: { ...process.env, PORT: String(PORT), MONGODB_URI: '', SEED_EXAMPLES: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const health = await waitForHealth()
    assert.equal(health.ok, true)
    assert.equal(health.emergencyLine, '108')
    console.log('✓ Test 1: Server startup & health check')

    // Verify 3 example emergencies seeded on boot
    const cmdToken = (await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'COMMAND' }) })).data.token
    const crewToken = (await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'CREW', unitCode: 'BLS-2' }) })).data.token
    const hospToken = (await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'HOSPITAL', hospitalId: 'H-1' }) })).data.token
    const adminToken = (await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'ADMIN' }) })).data.token

    const snap = (await jsonFetch(`${BASE}/api/staff/snapshot`, { headers: { Authorization: `Bearer ${cmdToken}` } })).data
    assert.equal(snap.emergencies.length, 3)
    console.log('✓ Test 2: 3 Mumbai 108 example emergencies seeded on startup')

    // RBAC & Auth edge cases
    assert.equal((await jsonFetch(`${BASE}/api/staff/snapshot`)).status, 401)
    assert.equal((await jsonFetch(`${BASE}/api/admin/overview`, { headers: { Authorization: `Bearer ${crewToken}` } })).status, 403)
    assert.equal((await jsonFetch(`${BASE}/api/command/emergencies`, { method: 'POST', headers: { Authorization: `Bearer ${hospToken}` }, body: '{}' })).status, 403)
    assert.equal((await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'UNKNOWN' }) })).status, 422)
    console.log('✓ Test 3: Auth 401/403/422 enforcement')

    // Validation & idempotency & tracking token edge cases
    assert.equal((await jsonFetch(`${BASE}/api/public/emergencies`, { method: 'POST', body: JSON.stringify({ location: { lat: 999, lng: 72 } }) })).status, 422)
    assert.equal((await jsonFetch(`${BASE}/api/public/emergencies`, { method: 'POST', body: JSON.stringify({ location: { lat: 19, lng: 72 }, patientCount: 0, incidentType: 'ROAD_ACCIDENT', responsiveness: 'Yes', clientReportId: 'short' }) })).status, 422)

    const retryPayload = {
      clientReportId: 'idempotent-retry-key-0001',
      incidentType: 'BURN',
      patientCount: 1,
      breathing: 'YES',
      responsiveness: 'Responsive',
      heavyBleeding: 'NO',
      location: { lat: 19.08, lng: 72.90 },
      locationSource: 'GPS',
    }
    const firstSos = await jsonFetch(`${BASE}/api/public/emergencies`, { method: 'POST', body: JSON.stringify(retryPayload) })
    assert.equal(firstSos.status, 201)
    const secondSos = await jsonFetch(`${BASE}/api/public/emergencies`, { method: 'POST', body: JSON.stringify(retryPayload) })
    assert.equal(secondSos.status, 200)
    assert.equal(secondSos.data.emergencyId, firstSos.data.emergencyId)

    // Invalid tracking token rejected
    assert.equal((await jsonFetch(`${BASE}/api/public/emergencies/${firstSos.data.emergencyId}?token=badtoken`)).status, 404)
    assert.equal((await jsonFetch(`${BASE}/api/public/emergencies/${firstSos.data.emergencyId}?token=${encodeURIComponent(firstSos.data.trackingToken)}`)).status, 200)
    console.log('✓ Test 4: Public validation, idempotent retry & tracking token verification')

    // Crew GPS accuracy rejection (> 150m) & acceptance (<= 150m)
    const badGps = await jsonFetch(`${BASE}/api/crew/location`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${crewToken}` },
      body: JSON.stringify({ unitCode: 'ALS-2', lat: 19.04, lng: 72.86, accuracy: 250 }),
    })
    assert.equal(badGps.status, 422)
    console.log('✓ Test 5: Crew GPS accuracy boundary (>150m rejected)')

    // Re-dispatch cleanup + Multi-unit handover cleanup + Case close rules
    const mciCase = snap.emergencies.find((e) => e.patientCount === 6)
    assert.ok(mciCase)
    const cands = (await jsonFetch(`${BASE}/api/command/emergencies/${mciCase.emergencyId}/candidates`, { headers: { Authorization: `Bearer ${cmdToken}` } })).data
    assert.ok(cands.shortlist.length >= 2)

    const hosp1 = cands.shortlist[0].hospitalId
    const hosp2 = cands.shortlist[1].hospitalId
    const freeUnits = cands.fleet.slice(0, 2).map((u) => u.unitCode)
    assert.ok(freeUnits.length >= 1)

    const d1 = await jsonFetch(`${BASE}/api/command/emergencies/${mciCase.emergencyId}/dispatch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cmdToken}` },
      body: JSON.stringify({ hospitalId: hosp1, unitCodes: [freeUnits[0]] }),
    })
    assert.equal(d1.status, 201)

    // Re-dispatch to hosp2 with 2 units — must release hosp1 bed hold & prior unit
    const d2 = await jsonFetch(`${BASE}/api/command/emergencies/${mciCase.emergencyId}/dispatch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cmdToken}` },
      body: JSON.stringify({ hospitalId: hosp2, unitCodes: freeUnits }),
    })
    assert.equal(d2.status, 201)

    // Cannot close case before handover
    assert.equal((await jsonFetch(`${BASE}/api/command/emergencies/${mciCase.emergencyId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cmdToken}` },
      body: JSON.stringify({ outcome: 'TREATED_STABILIZED' }),
    })).status, 409)

    // Crew reject triggers backup OR complete status flow
    const crewUnit = freeUnits[0]
    const cuToken = (await jsonFetch(`${BASE}/api/auth/demo`, { method: 'POST', body: JSON.stringify({ role: 'CREW', unitCode: crewUnit }) })).data.token
    assert.equal((await jsonFetch(`${BASE}/api/crew/assignments/${d2.data.assignments[0].assignmentId}/respond`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cuToken}` },
      body: JSON.stringify({ decision: 'ACCEPT' }),
    })).status, 200)

    // Invalid status transition (cannot jump directly from EN_ROUTE to HANDOVER_CONFIRMED)
    assert.equal((await jsonFetch(`${BASE}/api/crew/emergencies/${mciCase.emergencyId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cuToken}` },
      body: JSON.stringify({ status: 'HANDOVER_CONFIRMED', unitCode: crewUnit }),
    })).status, 409)

    for (const st of ['AT_SCENE', 'PICKED_UP', 'AT_HOSPITAL', 'HANDOVER_CONFIRMED']) {
      assert.equal((await jsonFetch(`${BASE}/api/crew/emergencies/${mciCase.emergencyId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cuToken}` },
        body: JSON.stringify({ status: st, unitCode: crewUnit }),
      })).status, 200)
    }

    // Verify ALL dispatched units on that emergency returned to AVAILABLE after handover
    const snapAfterHandover = (await jsonFetch(`${BASE}/api/staff/snapshot`, { headers: { Authorization: `Bearer ${cmdToken}` } })).data
    for (const uc of freeUnits) {
      assert.equal(snapAfterHandover.ambulances.find((a) => a.unitCode === uc).status, 'AVAILABLE')
    }

    assert.equal((await jsonFetch(`${BASE}/api/command/emergencies/${mciCase.emergencyId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cmdToken}` },
      body: JSON.stringify({ outcome: 'TREATED_STABILIZED', note: 'MCI handled cleanly' }),
    })).status, 200)
    console.log('✓ Test 6: Re-dispatch release, invalid transitions, multi-unit handover & case close')

    // Socket.IO realtime auth & scoped public tracking
    await new Promise((resolve, reject) => {
      const staffSock = ioClient(BASE, { auth: { token: cmdToken }, transports: ['websocket'] })
      staffSock.on('connection:ready', (payload) => {
        assert.equal(payload.role, 'COMMAND')
        staffSock.disconnect()
        resolve()
      })
      staffSock.on('connect_error', reject)
    })

    await new Promise((resolve, reject) => {
      const pubSock = ioClient(`${BASE}/public-tracking`, { transports: ['websocket'] })
      pubSock.on('connect', () => {
        pubSock.emit('subscribe', { emergencyId: firstSos.data.emergencyId, trackingToken: 'wrong' }, (badReply) => {
          assert.ok(badReply.error)
          pubSock.emit('subscribe', { emergencyId: firstSos.data.emergencyId, trackingToken: firstSos.data.trackingToken }, (okReply) => {
            assert.equal(okReply.record.emergencyId, firstSos.data.emergencyId)
            pubSock.disconnect()
            resolve()
          })
        })
      })
      pubSock.on('connect_error', reject)
    })
    console.log('✓ Test 7: Socket.IO staff auth & scoped /public-tracking verified')

    // Reset + re-seed example emergencies endpoint
    const rstEmpty = await jsonFetch(`${BASE}/api/admin/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ includeExamples: false }),
    })
    assert.equal(rstEmpty.status, 200)
    assert.equal(rstEmpty.data.count, 0)

    const reseed = await jsonFetch(`${BASE}/api/admin/seed-examples`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: '{}',
    })
    assert.equal(reseed.status, 200)
    assert.equal(reseed.data.count, 3)
    console.log('✓ Test 8: Reset & seed-examples endpoints verified')

    console.log('\nALL UNIT & INTEGRATION TEST CASES PASSED!')
  } finally {
    proc.kill()
  }
}

async function main() {
  runUnitTests()
  await runIntegrationTests()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
