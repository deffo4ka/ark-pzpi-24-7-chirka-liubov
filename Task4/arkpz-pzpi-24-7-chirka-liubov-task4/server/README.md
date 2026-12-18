# IoT API server

1. Install the server dependencies with `npm install`.
2. Select the MySQL database and apply `iot_schema.sql`, for example:
   `mysql -u root -p restaurant_db < iot_schema.sql`
3. Configure `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME` if the defaults (`localhost`, `3306`, `root`, empty password, and `restaurant_db`) do not match your setup.
4. Start the API with `npm start`; it listens on port `3000` by default. Set `PORT` to change it.

- `POST /api/iot/telemetry` accepts one JSON record or an array of up to 100 records. Each record requires `device_id`, `temperature_c` (-40..80), and `humidity_percent` (0..100). Average fields, `isStale` (or `is_stale`), and `uptime_ms` are optional.
- `GET /api/iot/telemetry?limit=50&device_id=warehouse-esp32-01` returns up to 100 latest records; `device_id` is optional.
