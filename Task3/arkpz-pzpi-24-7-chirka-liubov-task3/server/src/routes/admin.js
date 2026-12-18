import express from 'express';
import {
  createBackup,
  downloadBackup,
  listBackups,
  restoreBackup,
} from '../controllers/adminController.js';

const router = express.Router();

router.post('/backup', createBackup);
router.get('/backups', listBackups);
router.get('/backups/:filename', downloadBackup);
router.post('/restore', restoreBackup);

export default router;
