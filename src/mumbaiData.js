const MUMBAI_FLEET = [
  { unitCode: 'ALS-1', serviceLevel: 'ALS', hub: 'Fort / CST', lat: 18.9435, lng: 72.8355, status: 'AVAILABLE' },
  { unitCode: 'ALS-2', serviceLevel: 'ALS', hub: 'Sion / Dadar', lat: 19.0385, lng: 72.8615, status: 'AVAILABLE' },
  { unitCode: 'ALS-3', serviceLevel: 'ALS', hub: 'Andheri / Juhu', lat: 19.1155, lng: 72.8465, status: 'AVAILABLE' },
  { unitCode: 'BLS-1', serviceLevel: 'BLS', hub: 'Byculla / JJ', lat: 18.9655, lng: 72.8325, status: 'AVAILABLE' },
  { unitCode: 'BLS-2', serviceLevel: 'BLS', hub: 'Bandra West', lat: 19.0595, lng: 72.8325, status: 'AVAILABLE' },
  { unitCode: 'BLS-3', serviceLevel: 'BLS', hub: 'Chembur / Kurla', lat: 19.0625, lng: 72.8945, status: 'AVAILABLE' },
  { unitCode: 'BLS-4', serviceLevel: 'BLS', hub: 'Malad / Goregaon', lat: 19.1725, lng: 72.8465, status: 'AVAILABLE' },
  { unitCode: 'BLS-5', serviceLevel: 'BLS', hub: 'Ghatkopar / Mulund', lat: 19.0945, lng: 72.9125, status: 'AVAILABLE' },
]

const INITIAL_HAZARDS = [
  {
    hazardId: 'HZ-HINDMATA',
    name: 'Hindmata Flyover Waterlogging',
    kind: 'FLOOD',
    severity: 'HIGH',
    lat: 19.0052,
    lng: 72.8414,
    radiusKm: 0.65,
    delayMinutes: 7,
    active: true,
    advisory: 'Monsoon waterlogging near Dadar TT / Hindmata; ambulances rerouted via Dr. B.A. Road bypass.',
    provenance: 'SIMULATED',
  },
  {
    hazardId: 'HZ-SION',
    name: 'Sion Gandhi Market Flooding',
    kind: 'FLOOD',
    severity: 'MODERATE',
    lat: 19.0436,
    lng: 72.8622,
    radiusKm: 0.55,
    delayMinutes: 5,
    active: false,
    advisory: 'Road waterlogging near Sion Circle; add 5 min buffer or divert via Eastern Express Highway.',
    provenance: 'SIMULATED',
  },
  {
    hazardId: 'HZ-MILAN',
    name: 'Milan Subway Closure',
    kind: 'CLOSURE',
    severity: 'HIGH',
    lat: 19.0913,
    lng: 72.8421,
    radiusKm: 0.6,
    delayMinutes: 8,
    active: false,
    advisory: 'Subway closed due to flooding; use Santacruz flyover / Western Express Highway.',
    provenance: 'SIMULATED',
  },
  {
    hazardId: 'HZ-ANDHERI',
    name: 'Andheri Subway Waterlogging',
    kind: 'FLOOD',
    severity: 'HIGH',
    lat: 19.1197,
    lng: 72.8464,
    radiusKm: 0.6,
    delayMinutes: 8,
    active: false,
    advisory: 'Subway submerged; ambulances rerouted via Gokhale Bridge / WEH.',
    provenance: 'SIMULATED',
  },
]

const MUMBAI_LANDMARKS = [
  { keywords: ['dadar', 'hindmata', 'tt circle', 'shivaji park'], label: 'Dadar / Hindmata, Mumbai', zone: 'Dadar / Parel / Sion', lat: 19.0178, lng: 72.8478 },
  { keywords: ['sion', 'dharavi', 'king circle', 'kings circle'], label: 'Sion Circle, Mumbai', zone: 'Dadar / Parel / Sion', lat: 19.039, lng: 72.8619 },
  { keywords: ['parel', 'kem', 'lalbaug', 'lower parel'], label: 'Parel, Mumbai', zone: 'Dadar / Parel / Sion', lat: 19.0024, lng: 72.8415 },
  { keywords: ['fort', 'cst', 'csmt', 'vt', 'marine lines', 'colaba', 'churchgate', 'toll plaza'], label: 'Fort / CSMT, South Mumbai', zone: 'South Mumbai / Fort', lat: 18.9398, lng: 72.8355 },
  { keywords: ['byculla', 'nagpada', 'mazgaon', 'mumbai central'], label: 'Byculla / Nagpada, Mumbai', zone: 'South Mumbai / Fort', lat: 18.972, lng: 72.8305 },
  { keywords: ['bandra', 'bkc', 'bandra reclamation', 'sea link'], label: 'Bandra / BKC, Mumbai', zone: 'Bandra / Kurla', lat: 19.0596, lng: 72.8295 },
  { keywords: ['kurla', 'lbs marg', 'bkc connector'], label: 'Kurla West, Mumbai', zone: 'Bandra / Kurla', lat: 19.0726, lng: 72.8845 },
  { keywords: ['santacruz', 'wakola', 'vakola', 'kalina', 'milan'], label: 'Santacruz, Mumbai', zone: 'Bandra / Kurla', lat: 19.0843, lng: 72.8415 },
  { keywords: ['andheri', 'juhu', 'lokhandwala', 'jogeshwari', 'weh'], label: 'Andheri, Mumbai', zone: 'Andheri / Jogeshwari', lat: 19.1136, lng: 72.8697 },
  { keywords: ['chembur', 'govandi', 'mankhurd', 'deonar', 'eastern freeway'], label: 'Chembur, Mumbai', zone: 'Chembur / Govandi / Mulund', lat: 19.0522, lng: 72.9005 },
  { keywords: ['ghatkopar', 'vikhroli', 'powai', 'kanjurmarg'], label: 'Ghatkopar, Mumbai', zone: 'Chembur / Govandi / Mulund', lat: 19.086, lng: 72.909 },
  { keywords: ['mulund', 'bhandup', 'nahur'], label: 'Mulund, Mumbai', zone: 'Chembur / Govandi / Mulund', lat: 19.1726, lng: 72.9565 },
  { keywords: ['goregaon', 'malad', 'kandivali', 'borivali', 'dahisar'], label: 'Malad / Borivali, Mumbai', zone: 'Borivali / Malad', lat: 19.1874, lng: 72.8484 },
  { keywords: ['worli', 'prabhadevi', 'haji ali', 'tardeo'], label: 'Worli / Prabhadevi, Mumbai', zone: 'South Mumbai / Fort', lat: 19.0176, lng: 72.8162 },
]

function haversineKm(a, b) {
  const toRad = (v) => (v * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const f = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(f), Math.sqrt(1 - f))
}

function segmentToPointKm(a, b, p) {
  const steps = 8
  let minKm = Infinity
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const sample = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t }
    minKm = Math.min(minKm, haversineKm(sample, p))
  }
  return minKm
}

function evaluateRouteHazards(start, end, hazards) {
  const activeHazards = (hazards || []).filter((h) => h.active)
  const affected = []
  let extraMinutes = 0
  for (const h of activeHazards) {
    const dist = segmentToPointKm(start, end, h)
    if (dist <= h.radiusKm * 1.65) {
      affected.push({ hazardId: h.hazardId, name: h.name, kind: h.kind, delayMinutes: h.delayMinutes, advisory: h.advisory })
      extraMinutes += h.delayMinutes
    }
  }
  return { affected, extraMinutes }
}

function zoneForLocation(location) {
  let best = MUMBAI_LANDMARKS[0]
  let bestDist = Infinity
  for (const lm of MUMBAI_LANDMARKS) {
    const d = haversineKm(location, lm)
    if (d < bestDist) {
      bestDist = d
      best = lm
    }
  }
  return best.zone
}

function requiredUnitForEmergency(emergency) {
  const incident = String(emergency.incidentType || '').toUpperCase()
  const symptoms = (emergency.symptoms || []).map((s) => String(s).toLowerCase())
  if (incident === 'BURN' || symptoms.some((s) => /burn/.test(s))) return 'burns'
  if (incident === 'CHEST_PAIN' || symptoms.some((s) => /chest|cardiac/.test(s))) return 'cardiac'
  if (emergency.priority?.level === 'P1' && !emergency.massCasualty) return 'trauma'
  return 'emergency'
}

function rankHospitalsForEmergency(emergency, hospitals, hazards, roadEtasMap = null, excluded = []) {
  const preferredUnit = requiredUnitForEmergency(emergency)
  const requiredCount = Math.max(1, Number(emergency.patientCount) || 1)
  const isCritical = Boolean(emergency.priority?.lockedCritical || emergency.priority?.level === 'P1')
  const shortlisted = []
  const excludedReasons = []

  for (const hospital of hospitals) {
    if (!hospital.lat || !hospital.lng || hospital.eligibleForEmergencyDispatch === false) continue
    if (excluded.includes(hospital.hospitalId)) {
      excludedReasons.push({ hospitalId: hospital.hospitalId, name: hospital.name, reason: 'Excluded (prior decline, timeout, or redirect).' })
      continue
    }

    const unitObj = hospital.units?.[preferredUnit] || hospital.units?.emergency
    const unitName = hospital.units?.[preferredUnit] ? preferredUnit : 'emergency'
    const unitStatus = unitObj?.status || hospital.acceptance || 'ACCEPTING'

    if (hospital.acceptance === 'DIVERTING' || unitStatus === 'DIVERTING') {
      excludedReasons.push({ hospitalId: hospital.hospitalId, name: hospital.name, reason: `Skipped ${hospital.name}: ${unitName} diverting.` })
      continue
    }
    if (isCritical && !hospital.capabilities?.includes('Trauma')) {
      excludedReasons.push({ hospitalId: hospital.hospitalId, name: hospital.name, reason: `Skipped ${hospital.name}: Trauma capability not flagged.` })
      continue
    }
    const available = Number(unitObj?.available || 0)
    if (available < requiredCount) {
      excludedReasons.push({ hospitalId: hospital.hospitalId, name: hospital.name, reason: `Skipped ${hospital.name}: ${available} ${unitName} bed(s) free (< ${requiredCount} needed).` })
      continue
    }

    const baseKm = haversineKm(emergency.location, { lat: hospital.lat, lng: hospital.lng })
    const rawEta = roadEtasMap && roadEtasMap.has(hospital.hospitalId)
      ? roadEtasMap.get(hospital.hospitalId).etaMinutes
      : Math.max(3, Math.ceil(baseKm * 4.4))
    const routeSource = roadEtasMap && roadEtasMap.has(hospital.hospitalId)
      ? roadEtasMap.get(hospital.hospitalId).routeSource
      : 'SIMULATED_DISTANCE_ESTIMATE'

    const hazardEval = evaluateRouteHazards(emergency.location, { lat: hospital.lat, lng: hospital.lng }, hazards)
    const etaMinutes = rawEta + hazardEval.extraMinutes
    const etaRange = [Math.max(2, etaMinutes - 1), etaMinutes + Math.max(2, Math.round(etaMinutes * 0.28) + (hazardEval.affected.length ? 3 : 0))]

    // Time-to-treatment score: lower is better (ETA + load/limited penalty + capability bonus)
    const limitedPenalty = (hospital.acceptance === 'LIMITED' || unitStatus === 'LIMITED') ? 4 : 0
    const specialtyMatchBonus = unitName === preferredUnit ? -2 : 0
    const capacityHeadroomPenalty = available <= 2 ? 2 : 0
    const score = Math.max(1, Number((etaMinutes + limitedPenalty + capacityHeadroomPenalty + specialtyMatchBonus).toFixed(1)))

    const updatedAgeMin = Math.round((Date.now() - new Date(hospital.unitsUpdatedAt || Date.now()).getTime()) / 60000)
    const dataConfidence = updatedAgeMin <= 30 ? 'HIGH' : updatedAgeMin <= 120 ? 'MEDIUM' : 'STALE'

    const reasons = [
      `${available} ${unitName} bed(s) free (${unitStatus.toLowerCase()})`,
      `ETA ${etaRange[0]}–${etaRange[1]} min`,
      hospital.capabilities?.includes('Trauma') ? 'Trauma capable' : 'General emergency',
    ]
    if (hazardEval.affected.length) {
      reasons.push(`+${hazardEval.extraMinutes}m flood/closure detour (${hazardEval.affected.map((a) => a.name).join(', ')})`)
    }

    shortlisted.push({
      hospitalId: hospital.hospitalId,
      hospital,
      unitName,
      reservedCount: requiredCount,
      etaMinutes,
      etaRange,
      routeSource,
      hazards: hazardEval.affected,
      floodDelayMinutes: hazardEval.extraMinutes,
      score,
      dataConfidence,
      reasons,
    })
  }

  shortlisted.sort((a, b) => a.score - b.score || a.etaMinutes - b.etaMinutes)
  return {
    shortlist: shortlisted,
    excluded: excludedReasons,
  }
}

function distributeMciPatients(emergency, hospitals, hazards, roadEtasMap = null) {
  const tags = emergency.triageTags || []
  const priorityOrder = { IMMEDIATE: 0, DELAYED: 1, UNTAGGED: 2, MINOR: 3, DECEASED: 4 }
  const activePatients = tags
    .filter((t) => t.category !== 'DECEASED')
    .sort((a, b) => (priorityOrder[a.category] ?? 3) - (priorityOrder[b.category] ?? 3))

  const tempAvailable = new Map()
  for (const h of hospitals) {
    tempAvailable.set(h.hospitalId, {
      trauma: Number(h.units?.trauma?.available || 0),
      emergency: Number(h.units?.emergency?.available || 0),
    })
  }

  const allocations = []
  for (const patient of activePatients) {
    const needTrauma = patient.category === 'IMMEDIATE'
    const unitKey = needTrauma ? 'trauma' : 'emergency'
    const candidates = hospitals
      .filter((h) => {
        if (!h.lat || !h.lng || h.eligibleForEmergencyDispatch === false || h.acceptance === 'DIVERTING') return false
        const counts = tempAvailable.get(h.hospitalId)
        if (!counts) return false
        if (needTrauma && !h.capabilities?.includes('Trauma')) return false
        return counts[unitKey] >= 1 || (!needTrauma && counts.emergency >= 1)
      })
      .map((h) => {
        const km = haversineKm(emergency.location, { lat: h.lat, lng: h.lng })
        const rawEta = roadEtasMap?.has(h.hospitalId) ? roadEtasMap.get(h.hospitalId).etaMinutes : Math.max(3, Math.ceil(km * 4.4))
        const haz = evaluateRouteHazards(emergency.location, { lat: h.lat, lng: h.lng }, hazards)
        return { hospital: h, eta: rawEta + haz.extraMinutes }
      })
      .sort((a, b) => a.eta - b.eta)

    const picked = candidates[0]
    if (picked) {
      const counts = tempAvailable.get(picked.hospital.hospitalId)
      counts[unitKey] = Math.max(0, counts[unitKey] - 1)
      allocations.push({
        patientId: patient.patientId,
        category: patient.category,
        hospitalId: picked.hospital.hospitalId,
        hospitalName: picked.hospital.name,
        unit: unitKey,
        etaMinutes: picked.eta,
      })
    } else {
      allocations.push({
        patientId: patient.patientId,
        category: patient.category,
        hospitalId: null,
        hospitalName: 'Overflow hold / awaiting bed',
        unit: unitKey,
        etaMinutes: null,
      })
    }
  }
  return allocations
}

function parseIncomingSms(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return { kind: 'INVALID', error: 'SMS text is empty.' }

  // Crew SMS command: e.g. "GH ALS-1 ONSCENE" or "GH ALS-2 ENROUTE"
  const crewMatch = text.match(/^GH\s+((?:ALS|BLS|GH)-\d+)\s+(ACCEPT|ENROUTE|EN_ROUTE|ONSCENE|AT_SCENE|PICKEDUP|PICKED_UP|ATHOSPITAL|AT_HOSPITAL|HANDOVER)/i)
  if (crewMatch) {
    const statusMap = {
      ACCEPT: 'ACCEPT',
      ENROUTE: 'EN_ROUTE',
      EN_ROUTE: 'EN_ROUTE',
      ONSCENE: 'AT_SCENE',
      AT_SCENE: 'AT_SCENE',
      PICKEDUP: 'PICKED_UP',
      PICKED_UP: 'PICKED_UP',
      ATHOSPITAL: 'AT_HOSPITAL',
      AT_HOSPITAL: 'AT_HOSPITAL',
      HANDOVER: 'HANDOVER_CONFIRMED',
    }
    return {
      kind: 'CREW_STATUS',
      unitCode: crewMatch[1].toUpperCase(),
      action: statusMap[crewMatch[2].toUpperCase()],
      rawText: text,
    }
  }

  // Coded SMS from offline SOS mode: GH1|ACC|10|NR|19.0760,72.8777|#REF
  if (/^GH1\|/i.test(text)) {
    const parts = text.split('|')
    const codeMap = {
      ACC: 'ROAD_ACCIDENT',
      CHEST: 'CHEST_PAIN',
      BREATH: 'BREATHING_DIFFICULTY',
      BURN: 'BURN',
      PREG: 'PREGNANCY_EMERGENCY',
      ILL: 'MEDICAL_ILLNESS',
      OTHER: 'OTHER_INJURY',
    }
    const incidentType = codeMap[(parts[1] || 'ACC').toUpperCase()] || 'ROAD_ACCIDENT'
    const patientCount = Math.max(1, Math.min(99, parseInt(parts[2] || '1', 10) || 1))
    const flagCode = (parts[3] || 'UNK').toUpperCase()
    const [latStr, lngStr] = (parts[4] || '').split(',')
    const lat = Number(latStr)
    const lng = Number(lngStr)
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    return {
      kind: 'SOS',
      channel: 'CODED_SMS',
      incidentType,
      patientCount,
      breathing: flagCode.includes('NB') ? 'NO' : 'YES',
      responsiveness: flagCode.includes('NR') ? 'Not responding' : flagCode.includes('OK') ? 'Responsive' : 'Not sure',
      heavyBleeding: flagCode.includes('BL') ? 'YES' : 'NO',
      location: hasCoords ? { lat, lng } : { lat: 19.0178, lng: 72.8478 },
      locationLabel: hasCoords ? `Coded SMS GPS (${lat.toFixed(4)}, ${lng.toFixed(4)})` : 'Mumbai fallback centroid',
      locationSource: hasCoords ? 'CODED_SMS_GPS' : 'SMS_FALLBACK',
      notes: text,
    }
  }

  // Plain-text multilingual (English / Hindi / Hinglish / Marathi) SMS parser
  const lower = text.toLowerCase()
  let matchedLandmark = null
  for (const lm of MUMBAI_LANDMARKS) {
    if (lm.keywords.some((kw) => lower.includes(kw))) {
      matchedLandmark = lm
      break
    }
  }
  const location = matchedLandmark
    ? { lat: matchedLandmark.lat, lng: matchedLandmark.lng }
    : { lat: 19.0178, lng: 72.8478 }

  const countMatch = lower.match(/(\d+)\s*(?:injured|hurt|patients|people|log|ghayal|zakhmi|mariz|rugn)?/)
  const patientCount = countMatch ? Math.max(1, Math.min(99, Number(countMatch[1]))) : 1

  let incidentType = 'ROAD_ACCIDENT'
  if (/burn|aag|jal|aag lag/.test(lower)) incidentType = 'BURN'
  else if (/chest|heart|chhati|dil/.test(lower)) incidentType = 'CHEST_PAIN'
  else if (/breath|saans|shwas|dum/.test(lower)) incidentType = 'BREATHING_DIFFICULTY'
  else if (/pregnan|delivery|prasuti|garbh/.test(lower)) incidentType = 'PREGNANCY_EMERGENCY'

  const notBreathing = /stopped breathing|not breathing|no breath|saans nahi|shwas nahi/.test(lower)
  const notResponding = /not responding|unconscious|unresponsive|behosh|beshuddh|hosh nahi/.test(lower)
  const heavyBleeding = /heavy bleeding|bleeding|khoon|rakt/.test(lower)

  return {
    kind: 'SOS',
    channel: 'PLAIN_TEXT_SMS',
    incidentType,
    patientCount,
    breathing: notBreathing ? 'NO' : 'NOT_SURE',
    responsiveness: notResponding || notBreathing ? 'Not responding' : 'Not sure',
    heavyBleeding: heavyBleeding ? 'YES' : 'NOT_SURE',
    location,
    locationLabel: matchedLandmark ? matchedLandmark.label : 'Mumbai SMS text location (unmatched landmark)',
    locationSource: matchedLandmark ? 'SMS_LANDMARK_MATCH' : 'SMS_CITY_FALLBACK',
    notes: text,
  }
}

function generateSimulatedHistory(hospitals) {
  const nowMs = Date.now()
  const zones = [
    { zone: 'South Mumbai / Fort', lat: 18.9398, lng: 72.8355, baseSceneMin: 6 },
    { zone: 'Dadar / Parel / Sion', lat: 19.0178, lng: 72.8478, baseSceneMin: 8 },
    { zone: 'Bandra / Kurla', lat: 19.066, lng: 72.857, baseSceneMin: 9 },
    { zone: 'Andheri / Jogeshwari', lat: 19.119, lng: 72.847, baseSceneMin: 12 },
    { zone: 'Chembur / Govandi / Mulund', lat: 19.065, lng: 72.905, baseSceneMin: 14 },
    { zone: 'Borivali / Malad', lat: 19.195, lng: 72.849, baseSceneMin: 15 },
  ]
  const priorities = ['P1', 'P1', 'P2', 'P2', 'P2', 'P3', 'P3', 'P3', 'P3', 'P4']
  const channels = ['APP', 'APP', 'APP', 'APP', 'APP', 'APP', 'SMS', 'SMS', 'OFFLINE_QUEUE', 'VOICE_108']
  const mappedHospitals = hospitals.filter((h) => h.lat && h.lng)
  const history = []

  for (let i = 0; i < 70; i += 1) {
    const z = zones[i % zones.length]
    const priority = priorities[i % priorities.length]
    const channel = channels[i % channels.length]
    const hoursAgo = (i * 2.3) % (24 * 6)
    const reportedAt = new Date(nowMs - hoursAgo * 3600000).toISOString()
    const callToDispatchSec = priority === 'P1' ? 45 + ((i * 11) % 55) : 90 + ((i * 23) % 240)
    const dispatchToSceneMin = z.baseSceneMin + ((i * 3) % 7) - 1
    const sceneToHospitalMin = 14 + ((i * 5) % 16)
    const arrivalToHandoverMin = 6 + ((i * 2) % 8)
    const rightHospitalFirstTime = (i % 5) !== 0
    const hosp = mappedHospitals[i % mappedHospitals.length]

    history.push({
      historyId: 'SIM-HIST-' + String(i + 1).padStart(3, '0'),
      zone: z.zone,
      priority,
      channel,
      reportedAt,
      callToDispatchSec,
      dispatchToSceneMin,
      sceneToHospitalMin,
      arrivalToHandoverMin,
      totalGoldenMin: Number((callToDispatchSec / 60 + dispatchToSceneMin + sceneToHospitalMin + arrivalToHandoverMin).toFixed(1)),
      rightHospitalFirstTime,
      hospitalId: hosp ? hosp.hospitalId : 'H-1',
      aiSuggested: (i % 3) === 0,
      aiAgreedWithRules: (i % 6) !== 0,
      aiRaisedPriority: (i % 9) === 0,
      dispatcherChangedAi: (i % 14) === 0,
      provenance: 'SIMULATED',
    })
  }
  return history
}

module.exports = {
  MUMBAI_FLEET,
  INITIAL_HAZARDS,
  MUMBAI_LANDMARKS,
  haversineKm,
  evaluateRouteHazards,
  zoneForLocation,
  requiredUnitForEmergency,
  rankHospitalsForEmergency,
  distributeMciPatients,
  parseIncomingSms,
  generateSimulatedHistory,
}
