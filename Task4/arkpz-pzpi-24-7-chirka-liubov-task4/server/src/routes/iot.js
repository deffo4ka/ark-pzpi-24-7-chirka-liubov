const express = require('express');
const { postTelemetry, getTelemetry } = require('../controllers/iotController');

const router = express.Router();

router.post('/telemetry', postTelemetry);
router.get('/telemetry', getTelemetry);

module.exports = router;
