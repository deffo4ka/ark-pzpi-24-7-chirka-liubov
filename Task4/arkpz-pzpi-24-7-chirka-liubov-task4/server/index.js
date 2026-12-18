const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const iotRoutes = require('./src/routes/iot');
const { setSocketServer } = require('./src/controllers/iotController');

const app = express();
const port = Number(process.env.PORT || 3000);
const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: clientOrigin,
    methods: ['GET', 'POST'],
  },
});

setSocketServer(io);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === clientOrigin) {
    res.setHeader('Access-Control-Allow-Origin', clientOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(origin === clientOrigin ? 204 : 403);
  }
  return next();
});

app.use(express.json({ limit: '64kb' }));
app.use('/api/iot', iotRoutes);

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: 'Request body must contain valid JSON.' });
  }
  console.error('Unhandled server error:', error);
  return res.status(500).json({ error: 'Internal server error.' });
});

server.listen(port, () => {
  console.log(`IoT API and Socket.IO listening on port ${port}`);
});
