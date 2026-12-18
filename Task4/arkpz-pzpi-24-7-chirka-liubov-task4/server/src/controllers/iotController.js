const pool = require('../config/db');

const MAX_BATCH_SIZE = 100;
const MAX_DEVICE_ID_LENGTH = 100;
const MAX_HISTORY_SIZE = 20;
const MIN_TEMPERATURE_C = Number(process.env.MIN_TEMPERATURE_C || 2);
const MAX_TEMPERATURE_C = Number(process.env.MAX_TEMPERATURE_C || 8);
const history = [];
let socketServer;

if (
  !Number.isFinite(MIN_TEMPERATURE_C) ||
  !Number.isFinite(MAX_TEMPERATURE_C) ||
  MIN_TEMPERATURE_C >= MAX_TEMPERATURE_C
) {
  throw new Error('Temperature thresholds must be finite and MIN_TEMPERATURE_C must be lower than MAX_TEMPERATURE_C.');
}

function isNumberInRange(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function setSocketServer(io) {
  socketServer = io;
}

function getSnapshot() {
  return {
    latest: history.length > 0 ? history[history.length - 1] : null,
    history: [...history],
    thresholds: {
      min_temperature_c: MIN_TEMPERATURE_C,
      max_temperature_c: MAX_TEMPERATURE_C,
    },
  };
}

function validateRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return 'Each telemetry record must be an object.';
  }

  if (
    typeof record.device_id !== 'string' ||
    record.device_id.trim().length === 0 ||
    record.device_id.length > MAX_DEVICE_ID_LENGTH
  ) {
    return 'device_id must be a non-empty string of at most 100 characters.';
  }

  if (!isNumberInRange(record.temperature_c, -40, 80)) {
    return 'temperature_c must be a finite number from -40 to 80.';
  }
  if (
    record.humidity_percent !== undefined &&
    record.humidity_percent !== null &&
    !isNumberInRange(record.humidity_percent, 0, 100)
  ) {
    return 'humidity_percent must be a finite number from 0 to 100 when provided.';
  }

  const averageTemperature = record.average_temperature_c ?? record.temperature_c;
  if (!isNumberInRange(averageTemperature, -40, 80)) {
    return 'average_temperature_c must be a finite number from -40 to 80.';
  }
  if (
    record.average_humidity_percent !== undefined &&
    record.average_humidity_percent !== null &&
    !isNumberInRange(record.average_humidity_percent, 0, 100)
  ) {
    return 'average_humidity_percent must be a finite number from 0 to 100 when provided.';
  }
  const isStale = record.isStale ?? record.is_stale;
  if (isStale !== undefined && typeof isStale !== 'boolean') {
    return 'isStale must be a boolean.';
  }
  if (
    record.uptime_ms !== undefined &&
    (!Number.isSafeInteger(record.uptime_ms) || record.uptime_ms < 0)
  ) {
    return 'uptime_ms must be a non-negative safe integer.';
  }

  return null;
}

function normalizeRecord(record) {
  const averageTemperature = record.average_temperature_c ?? record.temperature_c;
  return {
    device_id: record.device_id.trim(),
    temperature_c: record.temperature_c,
    average_temperature_c: averageTemperature,
    humidity_percent: record.humidity_percent ?? null,
    average_humidity_percent: record.average_humidity_percent ?? null,
    is_stale: record.isStale ?? record.is_stale ?? false,
    uptime_ms: record.uptime_ms ?? null,
    received_at: new Date().toISOString(),
    is_alert:
      averageTemperature < MIN_TEMPERATURE_C ||
      averageTemperature > MAX_TEMPERATURE_C,
  };
}

function recordTelemetry(record) {
  history.push(record);
  if (history.length > MAX_HISTORY_SIZE) {
    history.shift();
  }

  if (socketServer) {
    const snapshot = getSnapshot();
    socketServer.emit('temperature:update', snapshot);
    if (record.is_alert) {
      socketServer.emit('temperature:alert', {
        reading: record,
        thresholds: snapshot.thresholds,
        message:
          `Температура ${record.average_temperature_c.toFixed(1)} °C поза допустимим діапазоном ` +
          `${MIN_TEMPERATURE_C}–${MAX_TEMPERATURE_C} °C.`,
      });
    }
  }
}

async function postTelemetry(req, res) {
  const records = Array.isArray(req.body) ? req.body : [req.body];
  if (records.length === 0 || records.length > MAX_BATCH_SIZE) {
    return res.status(400).json({ error: `Provide between 1 and ${MAX_BATCH_SIZE} records.` });
  }

  for (let index = 0; index < records.length; index += 1) {
    const error = validateRecord(records[index]);
    if (error) {
      return res.status(400).json({ error, index });
    }
  }

  const normalizedRecords = records.map(normalizeRecord);
  const databaseRecords = normalizedRecords.filter(
    (record) => record.humidity_percent !== null,
  );
  let connection;
  try {
    if (databaseRecords.length > 0) {
      connection = await pool.getConnection();
      await connection.beginTransaction();

      for (const record of databaseRecords) {
        await connection.execute(
          `INSERT INTO iot_devices (device_id)
           VALUES (?)
           ON DUPLICATE KEY UPDATE last_seen_at = CURRENT_TIMESTAMP`,
          [record.device_id],
        );
        await connection.execute(
          `INSERT INTO iot_telemetry
             (device_id, temperature_c, humidity_percent, average_temperature_c,
              average_humidity_percent, is_stale, uptime_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            record.device_id,
            record.temperature_c,
            record.humidity_percent,
            record.average_temperature_c,
            record.average_humidity_percent ?? record.humidity_percent,
            record.is_stale,
            record.uptime_ms,
          ],
        );
      }

      await connection.commit();
    }

    normalizedRecords.forEach(recordTelemetry);
    return res.status(201).json({
      received: normalizedRecords.length,
      inserted: databaseRecords.length,
      latest: normalizedRecords[normalizedRecords.length - 1],
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Failed to roll back IoT telemetry transaction:', rollbackError);
      }
    }
    console.error('Failed to save IoT telemetry:', error);
    return res.status(500).json({ error: 'Failed to save telemetry.' });
  } finally {
    if (connection) {
      connection.release();
    }
  }
}

function getStatus(req, res) {
  return res.json(getSnapshot());
}

async function getTelemetry(req, res) {
  const requestedLimit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
    return res.status(400).json({ error: 'limit must be an integer from 1 to 100.' });
  }

  const deviceId = req.query.device_id;
  if (deviceId !== undefined &&
      (typeof deviceId !== 'string' || deviceId.trim().length === 0 ||
       deviceId.length > MAX_DEVICE_ID_LENGTH)) {
    return res.status(400).json({ error: 'device_id must be a non-empty string of at most 100 characters.' });
  }

  try {
    const query = deviceId
      ? `SELECT id, device_id, temperature_c, humidity_percent, average_temperature_c,
                average_humidity_percent, is_stale, uptime_ms, received_at
         FROM iot_telemetry
         WHERE device_id = ?
         ORDER BY received_at DESC, id DESC
         LIMIT ?`
      : `SELECT id, device_id, temperature_c, humidity_percent, average_temperature_c,
                average_humidity_percent, is_stale, uptime_ms, received_at
         FROM iot_telemetry
         ORDER BY received_at DESC, id DESC
         LIMIT ?`;
    const parameters = deviceId
      ? [deviceId.trim(), requestedLimit]
      : [requestedLimit];
    const [rows] = await pool.execute(query, parameters);
    return res.json(rows);
  } catch (error) {
    console.error('Failed to read IoT telemetry:', error);
    return res.status(500).json({ error: 'Failed to read telemetry.' });
  }
}

module.exports = {
  getStatus,
  getTelemetry,
  postTelemetry,
  setSocketServer,
};
