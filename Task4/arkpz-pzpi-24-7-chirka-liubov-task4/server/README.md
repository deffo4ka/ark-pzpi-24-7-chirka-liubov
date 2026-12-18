# IoT API server

1. Install the server dependencies with `npm install`.
2. For database persistence of records that include humidity, select the MySQL database and apply `iot_schema.sql`, for example:
   `mysql -u root -p restaurant_db < iot_schema.sql`
3. Configure `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME` if the defaults (`localhost`, `3306`, `root`, empty password, and `restaurant_db`) do not match your setup.
4. Start the API and Socket.IO server with `npm start`; it listens on port `3000` by default. Set `PORT` to change it. The React app origin defaults to `http://localhost:5173`; override it with `CLIENT_ORIGIN`.

- `POST /api/iot/telemetry` accepts one JSON record or an array of up to 100 records. Each record requires `device_id` and `temperature_c` (-40..80); average temperature, humidity, `isStale` (or `is_stale`), and `uptime_ms` are optional. NTC-only records are kept in a 20-record in-memory history; records with humidity continue to be saved to MySQL.
- `GET /api/iot/telemetry?limit=50&device_id=warehouse-esp32-01` returns up to 100 latest records; `device_id` is optional.
- `GET /api/iot/status` returns the latest in-memory reading, up to 20 recent readings, and alert thresholds.
- Socket.IO events: `temperature:update` (status snapshot) and `temperature:alert` (out-of-range reading). Defaults are `MIN_TEMPERATURE_C=2` and `MAX_TEMPERATURE_C=8`; both can be changed through environment variables.

For a Wokwi demo, run `ngrok http 3000` and set `SERVER_URL` in `iot/sketch.ino` to `https://<ngrok-host>/api/iot/telemetry`.
