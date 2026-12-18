CREATE TABLE IF NOT EXISTS iot_devices (
  device_id VARCHAR(100) NOT NULL PRIMARY KEY,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS iot_telemetry (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id VARCHAR(100) NOT NULL,
  temperature_c DECIMAL(5, 2) NOT NULL,
  humidity_percent DECIMAL(5, 2) NOT NULL,
  average_temperature_c DECIMAL(5, 2) NOT NULL,
  average_humidity_percent DECIMAL(5, 2) NOT NULL,
  is_stale BOOLEAN NOT NULL DEFAULT FALSE,
  uptime_ms BIGINT UNSIGNED NULL,
  received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_iot_telemetry_device_received (device_id, received_at),
  CONSTRAINT fk_iot_telemetry_device
    FOREIGN KEY (device_id) REFERENCES iot_devices (device_id)
    ON DELETE CASCADE
);
