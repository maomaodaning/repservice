import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { pool } from '../db/pool';
import { AppError } from '../middleware/errorHandler';
import { sendEmail } from './mailService';
import { UserRole } from '../types';

interface FoundUser {
  id: number;
  password_hash: string;
  role: UserRole;
}

async function findByLogin(login: string): Promise<FoundUser | null> {
  const queries = [
    { table: 'client', idCol: 'client_id', role: 'client' as UserRole },
    { table: 'master', idCol: 'master_id', role: 'master' as UserRole },
    { table: 'admin', idCol: 'admin_id', role: 'admin' as UserRole },
  ];

  for (const q of queries) {
    const res = await pool.query(
      `SELECT ${q.idCol} AS id, password_hash FROM ${q.table} WHERE login = $1`,
      [login]
    );
    if (res.rows.length > 0) {
      return { id: res.rows[0].id, password_hash: res.rows[0].password_hash, role: q.role };
    }
  }
  return null;
}

export async function authenticate(login: string, password: string) {
  const user = await findByLogin(login);
  if (!user) throw new AppError('Неверный логин или пароль', 401);

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) throw new AppError('Неверный логин или пароль', 401);

  return { id: user.id, role: user.role };
}
function generatePassword(length = 10): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let password = '';
  for (let i = 0; i < length; i++) {
    password += chars[crypto.randomInt(chars.length)];
  }
  return password;
}

export async function resetPassword(login: string): Promise<{ email: string }> {
  const clientRes = await pool.query(
    `SELECT client_id AS id, email, full_name FROM client WHERE login = $1`,
    [login]
  );

  if (clientRes.rows.length === 0) {
    const staffRes = await pool.query(
      `SELECT 1 FROM master WHERE login = $1
       UNION
       SELECT 1 FROM admin WHERE login = $1`,
      [login]
    );
    if (staffRes.rows.length > 0) {
      throw new AppError('К аккаунту не привязана электронная почта', 400);
    }
    throw new AppError('Аккаунт с таким логином не найден', 404);
  }

  const client = clientRes.rows[0];
  if (!client.email) {
    throw new AppError('К аккаунту не привязана электронная почта', 400);
  }

  const newPassword = generatePassword();

  const sent = await sendEmail(
    client.email,
    'Восстановление пароля',
    `Здравствуйте, ${client.full_name}!\n\n` +
      `Вы запросили восстановление пароля в системе ремонта цифровой техники.\n` +
      `Ваш новый пароль: ${newPassword}\n\n` +
      `После входа рекомендуем сменить пароль. Если вы не запрашивали восстановление, проигнорируйте это письмо.`
  );

  if (!sent) {
    throw new AppError('Не удалось отправить письмо. Попробуйте позже', 500);
  }

  const hash = await bcrypt.hash(newPassword, 10);
  await pool.query(`UPDATE client SET password_hash = $1 WHERE client_id = $2`, [hash, client.id]);

  return { email: client.email };
}

export async function registerClient(data: {
  full_name: string;
  phone: string;
  email?: string;
  address?: string;
  login: string;
  password: string;
}) {
  // проверка, что логин свободен во всех трёх таблицах
  const existing = await findByLogin(data.login);
  if (existing) throw new AppError('Логин уже занят', 400);

  const hash = await bcrypt.hash(data.password, 10);
  const res = await pool.query(
    `INSERT INTO client (full_name, phone, email, address, login, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING client_id`,
    [data.full_name, data.phone, data.email || null, data.address || null, data.login, hash]
  );
  return { id: res.rows[0].client_id, role: 'client' as UserRole };
}

export async function createMaster(data: {
  full_name: string;
  phone: string;
  specialization?: string;
  login: string;
  password: string;
}) {
  // Проверяем, не занят ли логин (во всех трёх таблицах)
  const existing = await findByLogin(data.login);
  if (existing) throw new AppError('Логин уже занят', 400);

  const hash = await bcrypt.hash(data.password, 10);
  
  const res = await pool.query(
    `INSERT INTO master (full_name, phone, specialization, login, password_hash)
     VALUES ($1, $2, $3, $4, $5) RETURNING master_id`,
    [data.full_name, data.phone, data.specialization || null, data.login, hash]
  );
  
  return { id: res.rows[0].master_id, role: 'master' };
}