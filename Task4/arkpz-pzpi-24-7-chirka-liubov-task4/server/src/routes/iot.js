const express = require('express');
const {
  getStatus,
  getTelemetry,
  postTelemetry,
} = require('../controllers/iotController');

const router = express.Router();

router.post('/telemetry', postTelemetry);
router.get('/telemetry', getTelemetry);
router.get('/status', getStatus);

module.exports = router;
