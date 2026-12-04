//backupService.ts
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

export async function createDatabaseBackup(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Формируем имя файла (можно добавить дату, чтобы файлы не перезаписывались)
    const fileName = `backup_${new Date().toISOString().slice(0, 10)}.sql`;
    const filePath = path.join(__dirname, '../../', fileName);

    // Параметры подключения (берем из .env)
    const host = process.env.DB_HOST || 'localhost';
    const port = process.env.DB_PORT || '5432';
    const user = process.env.DB_USER || 'postgres';
    const dbName = process.env.DB_NAME || 'repair_service';
    
    // Устанавливаем пароль в переменную окружения для pg_dump
    const env = { ...process.env, PGPASSWORD: process.env.DB_PASSWORD };

    // Запускаем pg_dump
    // -F p (plain text), -O (без владельцев), -x (без прав доступа)
    const pgDump = spawn('pg_dump', [
      '-h', host,
      '-p', port,
      '-U', user,
      '-F', 'p',
      '-O',
      '-x',
      '-f', filePath,
      dbName
    ], { env });

    let errorOutput = '';

    pgDump.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    pgDump.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`Ошибка pg_dump: ${errorOutput}`));
      }

      // Читаем созданный файл и возвращаем его как Buffer
      try {
        const buffer = fs.readFileSync(filePath);
        // Удаляем временный файл, чтобы не засорять диск
        fs.unlinkSync(filePath);
        resolve(buffer);
      } catch (err) {
        reject(err);
      }
    });
  });
}