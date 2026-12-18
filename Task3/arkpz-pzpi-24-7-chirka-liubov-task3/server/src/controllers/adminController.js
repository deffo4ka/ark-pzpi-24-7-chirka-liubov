import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../config/db.js';

const controllerDirectory = path.dirname(fileURLToPath(import.meta.url));
const backupDirectory = path.resolve(controllerDirectory, '../../backups');
const backupFilenamePattern = /^backup-[0-9TZ_-]+\.json$/;

const resolveBackupPath = (filename) => {
  if (
    typeof filename !== 'string'
    || !backupFilenamePattern.test(filename)
    || path.basename(filename) !== filename
  ) {
    return null;
  }

  const resolvedPath = path.resolve(backupDirectory, filename);
  const relativePath = path.relative(backupDirectory, resolvedPath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return null;
  }

  return resolvedPath;
};

const getBaseTableNames = async (connection) => {
  const [rows] = await connection.query(
    "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'",
  );
  return rows.map((row) => Object.values(row)[0]);
};

const getCreatedAtFromFilename = (filename) => {
  const match = filename.match(
    /^backup-(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)\.json$/,
  );
  if (!match) {
    return null;
  }

  return `${match[1]}:${match[2]}:${match[3]}.${match[4]}`;
};

export const createBackup = async (req, res) => {
  try {
    await mkdir(backupDirectory, { recursive: true });
    const tableNames = await getBaseTableNames(db);
    const createdAtUtc = new Date().toISOString();
    const filename = `backup-${createdAtUtc.replace(/[:.]/g, '-')}.json`;
    const data = {};
    const rowCounts = {};
    let totalRows = 0;

    for (const tableName of tableNames) {
      const [rows] = await db.query('SELECT * FROM ??', [tableName]);
      data[tableName] = rows;
      rowCounts[tableName] = rows.length;
      totalRows += rows.length;
    }

    const meta = {
      created_at_utc: createdAtUtc,
      tables_count: tableNames.length,
      total_rows: totalRows,
      row_counts: rowCounts,
    };
    const contents = JSON.stringify({ meta, data }, null, 2);
    const backupPath = resolveBackupPath(filename);
    await writeFile(backupPath, contents, 'utf8');
    const fileInfo = await stat(backupPath);

    return res.status(201).json({
      message: 'Backup created successfully',
      filename,
      size_bytes: fileInfo.size,
      ...meta,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Failed to create backup' });
  }
};

export const listBackups = async (req, res) => {
  try {
    let entries;
    try {
      entries = await readdir(backupDirectory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        return res.status(200).json({ count: 0, backups: [] });
      }
      throw error;
    }

    const backups = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && backupFilenamePattern.test(entry.name))
        .map(async (entry) => {
          const fileInfo = await stat(path.resolve(backupDirectory, entry.name));
          return {
            filename: entry.name,
            size_bytes: fileInfo.size,
            created_at_utc: getCreatedAtFromFilename(entry.name),
          };
        }),
    );
    backups.sort((first, second) => (
      (second.created_at_utc || '').localeCompare(first.created_at_utc || '')
    ));

    return res.status(200).json({ count: backups.length, backups });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Failed to list backups' });
  }
};

export const downloadBackup = async (req, res) => {
  const backupPath = resolveBackupPath(req.params.filename);
  if (!backupPath) {
    return res.status(400).json({ error: 'Invalid backup filename' });
  }

  try {
    await stat(backupPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: 'Backup not found' });
    }
    console.error(error);
    return res.status(500).json({ error: 'Failed to access backup' });
  }

  return res.download(backupPath, req.params.filename, (error) => {
    if (error) {
      console.error(error);
      if (!res.headersSent) {
        const statusCode = error.code === 'ENOENT' ? 404 : 500;
        res.status(statusCode).json({
          error: statusCode === 404 ? 'Backup not found' : 'Failed to download backup',
        });
      }
    }
  });
};

export const restoreBackup = async (req, res) => {
  const backupPath = resolveBackupPath(req.body?.filename);
  if (!backupPath) {
    return res.status(400).json({ error: 'Invalid backup filename' });
  }

  let contents;
  try {
    contents = await readFile(backupPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: 'Backup not found' });
    }
    console.error(error);
    return res.status(500).json({ error: 'Failed to read backup' });
  }

  let backup;
  try {
    backup = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return res.status(400).json({ error: 'Backup contains invalid JSON' });
    }
    console.error(error);
    return res.status(500).json({ error: 'Failed to parse backup' });
  }

  if (
    !backup
    || typeof backup !== 'object'
    || !backup.data
    || typeof backup.data !== 'object'
    || Array.isArray(backup.data)
  ) {
    return res.status(400).json({ error: 'Backup must contain a data object' });
  }

  let connection;
  let foreignKeyChecksDisabled = false;
  try {
    connection = await db.getConnection();
    const actualTableNames = await getBaseTableNames(connection);
    const actualTableSet = new Set(actualTableNames);
    const tablesToRestore = Object.keys(backup.data)
      .filter((tableName) => actualTableSet.has(tableName));

    if (tablesToRestore.length === 0) {
      return res.status(400).json({ error: 'Backup has no tables in common with the database' });
    }

    for (const tableName of tablesToRestore) {
      if (!Array.isArray(backup.data[tableName])) {
        return res.status(400).json({ error: `Invalid rows for table ${tableName}` });
      }
    }

    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    foreignKeyChecksDisabled = true;
    await connection.beginTransaction();

    const rowCounts = {};
    for (const tableName of tablesToRestore) {
      const rows = backup.data[tableName];
      rowCounts[tableName] = rows.length;
      await connection.query('DELETE FROM ??', [tableName]);

      if (rows.length === 0) {
        continue;
      }

      const columns = [...new Set(rows.flatMap((row) => (
        row && typeof row === 'object' && !Array.isArray(row) ? Object.keys(row) : []
      )))];
      if (columns.length === 0 || rows.some((row) => (
        !row || typeof row !== 'object' || Array.isArray(row)
      ))) {
        throw new Error(`Invalid row data for table ${tableName}`);
      }

      const [columnDetails] = await connection.query('SHOW FULL COLUMNS FROM ??', [tableName]);
      const columnTypes = new Map(
        columnDetails.map((column) => [column.Field, column.Type.toLowerCase()]),
      );
      const values = rows.map((row) => columns.map((column) => {
        const value = row[column];
        if (value === undefined) {
          return null;
        }
        const isoDateMatch = typeof value === 'string'
          ? value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d{3})?Z$/)
          : null;
        if (
          isoDateMatch
          && /^(datetime|timestamp)\b/.test(columnTypes.get(column) || '')
        ) {
          return `${isoDateMatch[1]} ${isoDateMatch[2]}`;
        }
        if (isoDateMatch && /^date\b/.test(columnTypes.get(column) || '')) {
          const date = new Date(value);
          const year = date.getFullYear();
          const month = String(date.getMonth() + 1).padStart(2, '0');
          const day = String(date.getDate()).padStart(2, '0');
          return `${year}-${month}-${day}`;
        }
        return value;
      }));

      await connection.query(
        'INSERT INTO ?? (??) VALUES ?',
        [tableName, columns, values],
      );
    }

    await connection.commit();
    return res.status(200).json({
      message: 'Backup restored successfully',
      filename: req.body.filename,
      restored_at_utc: new Date().toISOString(),
      tables_restored: tablesToRestore.length,
      row_counts: rowCounts,
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Rollback failed:', rollbackError);
      }
    }
    console.error(error);
    return res.status(500).json({ error: 'Failed to restore backup' });
  } finally {
    if (connection) {
      try {
        if (foreignKeyChecksDisabled) {
          await connection.query('SET FOREIGN_KEY_CHECKS = 1');
        }
      } catch (error) {
        console.error('Failed to re-enable foreign key checks:', error);
      } finally {
        connection.release();
      }
    }
  }
};
