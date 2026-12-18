const express = require('express');
const iotRoutes = require('./src/routes/iot');

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(express.json({ limit: '64kb' }));
app.use('/api/iot', iotRoutes);

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: 'Request body must contain valid JSON.' });
  }
  console.error('Unhandled server error:', error);
  return res.status(500).json({ error: 'Internal server error.' });
});

app.listen(port, () => {
  console.log(`IoT API listening on port ${port}`);
});
