import { Router } from 'express';
import { authenticate, registerClient, resetPassword } from '../services/authService';
import { AppError } from '../middleware/errorHandler';
import { pool } from '../db/pool';

export const authRouter = Router();

authRouter.post('/register', async (req, res, next) => {
  try {
    const { full_name, phone, email, address, login, password } = req.body;
    if (!full_name || !phone || !login || !password) {
      throw new AppError('Заполните обязательные поля', 400);
    }
    const user = await registerClient({ full_name, phone, email, address, login, password });
    req.session.user = user;
    res.status(201).json({ user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const { login, password } = req.body;
    if (!login || !password) throw new AppError('Введите логин и пароль', 400);
    
    const user = await authenticate(login, password);
    req.session.user = user;
    res.json({ user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/forgot-password', async (req, res, next) => {
  try {
    const { login } = req.body;
    if (!login || typeof login !== 'string' || !login.trim()) {
      throw new AppError('Введите логин', 400);
    }

    const { email } = await resetPassword(login.trim());
    const [name, domain] = email.split('@');
    const masked = name.length > 2
      ? `${name.slice(0, 2)}***@${domain}`
      : `***@${domain}`;

    res.json({ status: 'ok', email: masked });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.json({ status: 'ok' });
  });
});

authRouter.get('/me', async (req, res, next) => {
  if (!req.session.user) {
    return res.json({ user: null });
  }
  
  const { id, role } = req.session.user;
  let login = '';
  
  try {
    const table = role === 'client' ? 'client' : role === 'master' ? 'master' : 'admin';
    const idCol = role === 'client' ? 'client_id' : role === 'master' ? 'master_id' : 'admin_id';
    const result = await pool.query(`SELECT login FROM ${table} WHERE ${idCol} = $1`, [id]);
    login = result.rows[0]?.login || '';
  } catch (e) {
    console.error('Ошибка получения логина', e);
  }

  res.json({ user: { id, role, login } });
});