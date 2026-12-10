const mongoose = require('mongoose')

function collectionModel(name, key) {
  const schema = new mongoose.Schema(
    { [key]: { type: String, required: true, unique: true, index: true } },
    { strict: false, timestamps: true, versionKey: false },
  )
  return mongoose.models[name] || mongoose.model(name, schema)
}

module.exports = {
  Hospital: collectionModel('Hospital', 'sourceId'),
  Ambulance: collectionModel('Ambulance', 'unitCode'),
  Emergency: (() => {
    const schema = new mongoose.Schema(
      { emergencyId: { type: String, required: true, unique: true, index: true }, clientReportId: { type: String, unique: true, sparse: true, index: true } },
      { strict: false, timestamps: true, versionKey: false },
    )
    return mongoose.models.Emergency || mongoose.model('Emergency', schema)
  })(),
  DispatchAssignment: collectionModel('DispatchAssignment', 'assignmentId'),
  HospitalPreAlert: collectionModel('HospitalPreAlert', 'preAlertId'),
  EmergencyStatusHistory: collectionModel('EmergencyStatusHistory', 'eventId'),
  AuditLog: collectionModel('AuditLog', 'auditId'),
}
