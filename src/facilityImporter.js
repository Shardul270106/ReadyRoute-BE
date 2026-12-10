const fs = require('node:fs')
const path = require('node:path')

const SOURCE_FILES = {
  csv: '8d1c157e-9cee-4bae-a434-f1e6319edf32.csv',
  hospitalsKml: '23d3867f-3604-4b8b-b3b0-7c9770777f18.kml',
  maternityKml: '3866f702-d906-412c-91fe-25c03c7dcd4b.kml',
  dispensariesKml: '5bf84c1c-6eea-4cdc-be35-b4755fafc9a3.kml',
  mixedKml: '97f76956-9460-44d6-9264-fffa2bd9dbd2.kml',
}
const FALLBACK_REFERENCE_FILE = path.join(__dirname, 'data', 'facility-reference-fallback.json')

// Verified cross-references between CSV _id and hospitals KML OBJECTID_1.
// Matched explicitly by ward, address, and facility identity rather than name alone.
const VERIFIED_CSV_TO_HOSPITAL_KML = {
  '1': { kmlObjectId: '9', matchBasis: 'Ward A; Gokuldas Tejpal / G.T. Hospital, Fort / Dhobi Talao' },
  '2': { kmlObjectId: '27', matchBasis: 'Ward A; ENT Hospital, Maharshi Dadhichi Marg (specialty non-emergency)' },
  '3': { kmlObjectId: '7', matchBasis: 'Ward A; St George Hospital, CST / Fort' },
  '4': { kmlObjectId: '8', matchBasis: 'Ward A; Cama & Albless Hospital, Dhobi Talao' },
  '65': { kmlObjectId: '29', matchBasis: 'Ward E; Kasturba Hospital, Sane Guruji Marg' },
  '66': { kmlObjectId: '3', matchBasis: 'Ward E; BYL Nair Hospital (distinct from Nair Dental College #2)' },
  '67': { kmlObjectId: '1', matchBasis: 'Ward E; JJ Hospital / Grant Medical College' },
  '75': { kmlObjectId: '5', matchBasis: 'Ward F/N; Lokmanya Tilak Municipal General Hospital, Sion' },
  '79': { kmlObjectId: '4', matchBasis: 'Ward F/S; KEM / Seth G.S. Medical College, Parel' },
  '80': { kmlObjectId: '30', matchBasis: 'Ward F/S; GTB / Group Of T.B. Hospital, Jerbai Wadia Marg, Sewri (specialty non-emergency)' },
  '129': { kmlObjectId: '10', matchBasis: 'Ward H/E; V N Desai Municipal Gen Hospital, Golibar Santacruz East' },
  '166': { kmlObjectId: '11', matchBasis: 'Ward H/W; K B Bhabha Hospital, Bandra West' },
  '179': { kmlObjectId: '15', matchBasis: 'Ward K/E; HBT (Thackeray) Trauma Care, Jogeshwari East' },
  '195': { kmlObjectId: '6', matchBasis: 'Ward K/W; Dr. R N Cooper Hospital, Vile Parle West' },
  '206': { kmlObjectId: '21', matchBasis: 'Ward M/E; Shatabdi / Pt. MMM Centenary Hospital, Govandi East' },
  '207': { kmlObjectId: '20', matchBasis: 'Ward M/E-M/W; Maa Hospital, Chembur' },
  '236': { kmlObjectId: '22', matchBasis: 'Ward N; Rajawadi Hospital, Ghatkopar East' },
  '237': { kmlObjectId: '24', matchBasis: 'Ward N; Sant Muktabai Hospital, Ghatkopar West' },
  '243': { kmlObjectId: '13', matchBasis: 'Ward P/N; M W Desai Hospital, Govind Nagar Malad East' },
  '244': { kmlObjectId: '14', matchBasis: 'Ward P/N; S.K. Patil Hospital, Malad East' },
  '248': { kmlObjectId: '12', matchBasis: 'Ward P/S; Siddharth Municipal General Hospital, Goregaon West' },
  '254': { kmlObjectId: '17', matchBasis: 'Ward R/N; Harilal Bhagwati Municipal General Hospital, Borivali' },
  '260': { kmlObjectId: '16', matchBasis: 'Ward R/S; Dr Babasaheb Ambedkar (Shatabdi) Hospital, Kandivali West' },
  '274': { kmlObjectId: '23', matchBasis: 'Ward S; Jyotiba Phule / KMJ Phule General Hospital, Vikhroli' },
  '283': { kmlObjectId: '26', matchBasis: 'Ward T; M.T. Agarwal Municipal General Hospital, Mulund' },
  '284': { kmlObjectId: '25', matchBasis: 'Ward T; SVD / Veer Savarkar Hospital, Mulund East' },
}

function resolveDataDir() {
  const candidates = [
    process.env.FACILITY_DATA_DIR,
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, 'data'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, SOURCE_FILES.csv)) && fs.existsSync(path.join(dir, SOURCE_FILES.hospitalsKml))) {
      return dir
    }
  }
  return null
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function parseCsvLine(line) {
  const fields = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  fields.push(current)
  return fields
}

function parseCsvFile(filePath, filename) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length < 2) return { rows: [], blankBedRows: 0, blankContactRows: 0 }
  const headers = parseCsvLine(lines[0]).map((h) => h.trim())
  let blankBedRows = 0
  let blankContactRows = 0
  const rows = lines.slice(1).map((line, index) => {
    const values = parseCsvLine(line)
    const row = {}
    headers.forEach((header, colIdx) => {
      row[header] = (values[colIdx] || '').trim()
    })
    const rawBeds = row['No. of Beds']
    const parsedBeds = rawBeds !== '' && /^\d+$/.test(rawBeds) ? Number(rawBeds) : null
    if (parsedBeds === null) blankBedRows += 1
    if (!row.Contact) blankContactRows += 1
    const id = row._id || String(index + 1)
    return {
      csvId: id,
      rowIndex: index + 1,
      name: row['Hospital Name'] || 'Unnamed facility',
      ward: row['Ward Name'] || null,
      type: row['Type of Hospital/Health facility'] || 'Unknown',
      address: row.Address || '',
      listedTotalBeds: parsedBeds,
      contactRedacted: true,
      hasSourceContactField: Boolean(row.Contact),
      sourceReference: {
        file: filename,
        recordId: id,
        rowNumber: index + 2,
        verificationStatus: 'UNVERIFIED',
      },
    }
  })
  return { rows, blankBedRows, blankContactRows }
}

function parseKmlCoordinates(rawCoords) {
  if (!rawCoords) return { lat: null, lng: null, valid: false }
  const parts = String(rawCoords).trim().split(/\s+/)[0].split(',').map((part) => Number(part))
  const [lng, lat] = parts
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { lat: null, lng: null, valid: false }
  }
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)), valid: true }
}

function parseKmlFile(filePath, filename, kind) {
  const xml = fs.readFileSync(filePath, 'utf8')
  const docNameMatch = xml.match(/<Document>[\s\S]*?<name>\s*([\s\S]*?)\s*<\/name>/)
  const kmlDocumentName = docNameMatch ? decodeXml(docNameMatch[1]) : filename
  const placemarkBlocks = xml.match(/<Placemark[\s\S]*?<\/Placemark>/g) || []
  const nameCounts = new Map()
  const missingCoordinates = []

  const placemarks = placemarkBlocks.map((block, index) => {
    const nameMatch = block.match(/<name>\s*([\s\S]*?)\s*<\/name>/)
    const coordMatch = block.match(/<coordinates>\s*([\s\S]*?)\s*<\/coordinates>/)
    const simpleData = {}
    const sdRegex = /<SimpleData name="([^"]+)">\s*([\s\S]*?)\s*<\/SimpleData>/g
    let match
    while ((match = sdRegex.exec(block)) !== null) {
      simpleData[match[1]] = decodeXml(match[2])
    }

    const name = decodeXml(
      (nameMatch && nameMatch[1])
      || simpleData.NAME_OF_HO
      || simpleData.Name_of_Mat_Home
      || simpleData.Current_Na
      || simpleData.NAME
      || `Placemark ${index + 1}`,
    )
    const norm = name.toLowerCase()
    nameCounts.set(norm, (nameCounts.get(norm) || 0) + 1)

    const { lat, lng, valid } = parseKmlCoordinates(coordMatch ? coordMatch[1] : null)
    if (!valid) missingCoordinates.push(name)

    const ward = simpleData.WARD || simpleData.Ward || null
    const address = simpleData.ADDRESS || simpleData.Address || simpleData.Current_co || simpleData.LOCATION || ''
    const objectId = simpleData.OBJECTID_1 || simpleData.OBJECTID || String(index + 1)
    const kmlType = simpleData.TYPE || simpleData.OWNER_DEPT || simpleData.Owner_Dept || simpleData.BMC_Dept || kind

    const { category, eligibleForEmergencyDispatch, exclusionReason } = classifyKmlPlacemark(kind, name, kmlType)

    return {
      kind,
      kmlDocumentName,
      placemarkIndex: index + 1,
      objectId,
      name,
      ward,
      address,
      kmlType,
      lat,
      lng,
      coordinateStatus: valid ? 'VALID_POINT' : 'MISSING_COORDINATES',
      facilityCategory: category,
      eligibleForEmergencyDispatch,
      exclusionReason,
      contactRedacted: true,
      sourceReference: {
        file: filename,
        recordId: `${kmlDocumentName}#${objectId}`,
        placemarkIndex: index + 1,
        objectId,
        kmlDocumentName,
        originalName: name,
        verificationStatus: 'UNVERIFIED',
      },
    }
  })

  const repeatedNames = [...nameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name)
  return { filename, kmlDocumentName, placemarks, missingCoordinates, repeatedNames }
}

function classifyKmlPlacemark(kind, name, kmlType) {
  if (kind === 'maternity') {
    return {
      category: 'MATERNITY_HOME',
      eligibleForEmergencyDispatch: false,
      exclusionReason: 'Maternity homes are excluded from emergency ambulance dispatch by default.',
    }
  }
  if (kind === 'dispensary') {
    return {
      category: 'DISPENSARY',
      eligibleForEmergencyDispatch: false,
      exclusionReason: 'Dispensaries are excluded from emergency ambulance dispatch by default.',
    }
  }
  if (kind === 'mixed') {
    const isVet = /veterinary|pet vet/i.test(name)
    return {
      category: isVet ? 'VETERINARY' : 'UNVERIFIED_MIXED',
      eligibleForEmergencyDispatch: false,
      exclusionReason: isVet
        ? 'Veterinary facilities are excluded from emergency patient dispatch.'
        : 'Unverified mixed KML facility requires manual clinical/category verification before emergency matching.',
    }
  }
  if (/dental|eye hospital|t\.b\.?hospital|leprosy|ent hospital/i.test(name)) {
    return {
      category: 'SPECIALTY_NON_EMERGENCY',
      eligibleForEmergencyDispatch: false,
      exclusionReason: 'Specialty non-trauma facility (dental/eye/ENT/TB/leprosy) is excluded from emergency dispatch by default.',
    }
  }
  if (/special hospital/i.test(kmlType) && /kasturba/i.test(name)) {
    return {
      category: 'SPECIALTY_HOSPITAL',
      eligibleForEmergencyDispatch: true,
      exclusionReason: null,
    }
  }
  return {
    category: /major/i.test(kmlType) ? 'MAJOR_HOSPITAL' : 'PERIPHERAL_HOSPITAL',
    eligibleForEmergencyDispatch: true,
    exclusionReason: null,
  }
}

function classifyCsvOnlyRow(row) {
  const lower = row.name.toLowerCase()
  if (/maternity/i.test(lower)) return { category: 'MATERNITY_HOME', eligible: false }
  if (/dispensary/i.test(lower)) return { category: 'DISPENSARY', eligible: false }
  if (/eye |dental|ent |tb |t\.b|leprosy/i.test(lower)) return { category: 'SPECIALTY_NON_EMERGENCY', eligible: false }
  return { category: 'UNMAPPED_CSV_FACILITY', eligible: false }
}

function loadFacilityData() {
  const dataDir = resolveDataDir()
  if (!dataDir) {
    if (!fs.existsSync(FALLBACK_REFERENCE_FILE)) {
      throw new Error('Facility CSV/KML source files and the bundled reference snapshot could not be located.')
    }
    const fallback = JSON.parse(fs.readFileSync(FALLBACK_REFERENCE_FILE, 'utf8'))
    const summary = {
      ...fallback.summary,
      inputFilesAvailable: false,
      datasetMode: 'BUNDLED_REFERENCE_FALLBACK',
      provenance: 'USER_SUPPLIED_REFERENCE',
      verification: 'UNVERIFIED',
      contactFieldsRedacted: true,
    }
    console.warn('Facility CSV/KML files unavailable; using the bundled, contact-redacted reference snapshot (unverified).')
    return {
      allFacilities: fallback.allFacilities,
      emergencyHospitals: fallback.allFacilities.filter((item) => item.eligibleForEmergencyDispatch),
      summary,
      csvRows: [],
    }
  }

  const csvResult = parseCsvFile(path.join(dataDir, SOURCE_FILES.csv), SOURCE_FILES.csv)
  const kmlHospitals = parseKmlFile(path.join(dataDir, SOURCE_FILES.hospitalsKml), SOURCE_FILES.hospitalsKml, 'hospital')
  const kmlMaternity = parseKmlFile(path.join(dataDir, SOURCE_FILES.maternityKml), SOURCE_FILES.maternityKml, 'maternity')
  const kmlDispensaries = parseKmlFile(path.join(dataDir, SOURCE_FILES.dispensariesKml), SOURCE_FILES.dispensariesKml, 'dispensary')
  const kmlMixed = parseKmlFile(path.join(dataDir, SOURCE_FILES.mixedKml), SOURCE_FILES.mixedKml, 'mixed')

  const kmlHospitalByObjectId = new Map(kmlHospitals.placemarks.map((pm) => [pm.objectId, pm]))
  const matchedKmlObjectIds = new Set()
  const allFacilities = []

  for (const row of csvResult.rows) {
    const link = VERIFIED_CSV_TO_HOSPITAL_KML[row.csvId]
    const kmlMatch = link ? kmlHospitalByObjectId.get(link.kmlObjectId) : null
    if (kmlMatch) matchedKmlObjectIds.add(kmlMatch.objectId)

    const csvFallbackClass = classifyCsvOnlyRow(row)
    const facilityCategory = kmlMatch ? kmlMatch.facilityCategory : csvFallbackClass.category
    const eligibleForEmergencyDispatch = Boolean(kmlMatch && kmlMatch.eligibleForEmergencyDispatch && kmlMatch.lat && kmlMatch.lng)

    allFacilities.push({
      hospitalId: `H-${row.csvId}`,
      id: row.csvId,
      name: row.name,
      ward: row.ward,
      type: row.type,
      address: row.address || (kmlMatch ? kmlMatch.address : ''),
      listedTotalBeds: row.listedTotalBeds,
      lat: kmlMatch ? kmlMatch.lat : null,
      lng: kmlMatch ? kmlMatch.lng : null,
      coordinateStatus: kmlMatch ? kmlMatch.coordinateStatus : 'UNMAPPED_CSV_ONLY',
      locationSource: kmlMatch ? SOURCE_FILES.hospitalsKml : null,
      facilityCategory,
      eligibleForEmergencyDispatch,
      exclusionReason: kmlMatch ? kmlMatch.exclusionReason : 'CSV record has no verified KML coordinate mapping.',
      provenance: 'USER_SUPPLIED_REFERENCE',
      verification: 'UNVERIFIED',
      sourceDateStatus: 'MISSING_SOURCE_DATE',
      contactRedacted: true,
      sourceReference: {
        ...row.sourceReference,
        linkedKmlReference: kmlMatch
          ? {
            file: SOURCE_FILES.hospitalsKml,
            objectId: kmlMatch.objectId,
            placemarkIndex: kmlMatch.placemarkIndex,
            originalName: kmlMatch.name,
            matchBasis: link.matchBasis,
          }
          : null,
      },
    })
  }

  // Retain unmerged hospital KML placemarks as separate records (never merge by name alone).
  for (const pm of kmlHospitals.placemarks) {
    if (matchedKmlObjectIds.has(pm.objectId)) continue
    allFacilities.push({
      hospitalId: `H-KML-HOSP-${pm.objectId}`,
      id: `KML-HOSP-${pm.objectId}`,
      name: pm.name,
      ward: pm.ward,
      type: pm.kmlType,
      address: pm.address,
      listedTotalBeds: null,
      lat: pm.lat,
      lng: pm.lng,
      coordinateStatus: pm.coordinateStatus,
      locationSource: SOURCE_FILES.hospitalsKml,
      facilityCategory: pm.facilityCategory,
      eligibleForEmergencyDispatch: Boolean(pm.eligibleForEmergencyDispatch && pm.lat && pm.lng),
      exclusionReason: pm.exclusionReason,
      provenance: 'USER_SUPPLIED_REFERENCE',
      verification: 'UNVERIFIED',
      sourceDateStatus: 'MISSING_SOURCE_DATE',
      contactRedacted: true,
      sourceReference: pm.sourceReference,
    })
  }

  for (const kmlSet of [kmlMaternity, kmlDispensaries, kmlMixed]) {
    const prefix = kmlSet === kmlMaternity ? 'MAT' : kmlSet === kmlDispensaries ? 'DISP' : 'MIX'
    for (const pm of kmlSet.placemarks) {
      allFacilities.push({
        hospitalId: `F-KML-${prefix}-${pm.placemarkIndex}`,
        id: `KML-${prefix}-${pm.placemarkIndex}`,
        name: pm.name,
        ward: pm.ward,
        type: pm.kmlType,
        address: pm.address,
        listedTotalBeds: null,
        lat: pm.lat,
        lng: pm.lng,
        coordinateStatus: pm.coordinateStatus,
        locationSource: pm.lat && pm.lng ? kmlSet.filename : null,
        facilityCategory: pm.facilityCategory,
        eligibleForEmergencyDispatch: false,
        exclusionReason: pm.exclusionReason,
        provenance: 'USER_SUPPLIED_REFERENCE',
        verification: 'UNVERIFIED',
        sourceDateStatus: 'MISSING_SOURCE_DATE',
        contactRedacted: true,
        sourceReference: pm.sourceReference,
      })
    }
  }

  const emergencyHospitals = allFacilities.filter((item) => item.eligibleForEmergencyDispatch)
  const kmlSets = [kmlHospitals, kmlMaternity, kmlDispensaries, kmlMixed]
  const totalKmlPlacemarks = kmlSets.reduce((sum, set) => sum + set.placemarks.length, 0)
  const totalKmlWithCoords = kmlSets.reduce(
    (sum, set) => sum + set.placemarks.filter((pm) => pm.coordinateStatus === 'VALID_POINT').length,
    0,
  )
  const unresolvedCoordinates = kmlSets.flatMap((set) =>
    set.missingCoordinates.map((name) => ({ file: set.filename, name })),
  )

  const summary = {
    dataDirectory: path.basename(dataDir),
    csvFile: SOURCE_FILES.csv,
    csvRows: csvResult.rows.length,
    csvBlankBedRows: csvResult.blankBedRows,
    csvBlankContactRows: csvResult.blankContactRows,
    kmlFiles: kmlSets.map((set) => ({
      file: set.filename,
      documentName: set.kmlDocumentName,
      placemarks: set.placemarks.length,
      withCoordinates: set.placemarks.filter((pm) => pm.coordinateStatus === 'VALID_POINT').length,
      missingCoordinates: set.missingCoordinates,
      repeatedNames: set.repeatedNames,
    })),
    totalKmlPlacemarks,
    totalKmlWithCoords,
    totalRegistryRecords: allFacilities.length,
    verifiedCsvKmlLinks: matchedKmlObjectIds.size,
    emergencyEligibleHospitals: emergencyHospitals.length,
    excludedNonEmergencyFacilities: allFacilities.length - emergencyHospitals.length,
    unresolvedCoordinates,
    contactFieldsRedacted: true,
    verification: 'UNVERIFIED',
    provenance: 'USER_SUPPLIED_REFERENCE',
  }

  return {
    allFacilities,
    emergencyHospitals,
    csvRows: csvResult.rows,
    summary,
  }
}

module.exports = {
  SOURCE_FILES,
  loadFacilityData,
}
