//requestService.ts
import { pool } from '../db/pool';
import { AppError } from '../middleware/errorHandler';
import { sendEmail } from '../services/mailService';

export async function createRequest(clientId: number, data: {
  problem_description: string;
  device: {
    type: string;
    brand?: string;
    model?: string;
    serial_number?: string;
    condition?: string;
  };
}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Создаём устройство
    const deviceRes = await client.query(
      `INSERT INTO device (client_id, type, brand, model, serial_number, condition)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING device_id`,
      [
        clientId,
        data.device.type,
        data.device.brand || null,
        data.device.model || null,
        data.device.serial_number || null,
        data.device.condition || null,
      ]
    );
    const deviceId = deviceRes.rows[0].device_id;

    // 2. Ищем статус "Новая" (по умолчанию для новых заявок)
    const statusRes = await client.query(
      `SELECT status_id FROM status WHERE name = 'Новая' LIMIT 1`
    );
    if (statusRes.rows.length === 0) {
      throw new Error('Статус "Новая" не найден в справочнике');
    }
    const statusId = statusRes.rows[0].status_id;

    // 3. Создаём заявку
    const requestRes = await client.query(
      `INSERT INTO request (client_id, device_id, status_id, problem_description)
       VALUES ($1, $2, $3, $4) RETURNING request_id, created_at`,
      [clientId, deviceId, statusId, data.problem_description]
    );

    await client.query('COMMIT');
    return requestRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getClientRequests(clientId: number, statusName?: string) {
  // Теперь используется представление в БД
  let query = `
    SELECT * FROM v_client_requests
    WHERE client_id = $1
  `;
  const params: any[] = [clientId];

  if (statusName) {
    query += ` AND status_name = $2`;
    params.push(statusName);
  }

  query += ` ORDER BY created_at DESC`;
  const result = await pool.query(query, params);

  const requests = result.rows;
  // Старый код для подтягивания запчастей оставил как есть
  for (let req of requests) {
    if (req.report_id) {
      const partsRes = await pool.query(
        `SELECT rp.quantity, rp.price_at_moment, p.name AS part_name, p.article
         FROM request_part rp
         JOIN part p ON p.part_id = rp.part_id
         WHERE rp.request_id = $1`,
        [req.request_id]
      );
      req.used_parts = partsRes.rows;
    } else {
      req.used_parts = [];
    }
  }

  return requests;
}

export async function getRequestDetails(requestId: number, clientId: number) {
  const reqRes = await pool.query(
    `SELECT r.*, s.name AS status_name,
            d.type AS device_type, d.brand AS device_brand, d.model AS device_model, d.serial_number,
            m.full_name AS master_name
     FROM request r
     JOIN status s ON s.status_id = r.status_id
     JOIN device d ON d.device_id = r.device_id
     LEFT JOIN master m ON m.master_id = r.master_id
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );

  if (reqRes.rows.length === 0) {
    throw new AppError('Заявка не найдена', 404);
  }

  const request = reqRes.rows[0];

  // Получаем диагностику, отчёт и оплату
  const diagRes = await pool.query('SELECT * FROM diagnostic WHERE request_id = $1', [requestId]);
  const reportRes = await pool.query('SELECT * FROM work_report WHERE request_id = $1', [requestId]);
  const payRes = await pool.query('SELECT * FROM payment WHERE request_id = $1', [requestId]);

  // НОВОЕ: Получаем список использованных запчастей
  const partsRes = await pool.query(
    `SELECT rp.quantity, rp.price_at_moment, p.name AS part_name, p.article
     FROM request_part rp
     JOIN part p ON p.part_id = rp.part_id
     WHERE rp.request_id = $1`,
    [requestId]
  );

  return {
    ...request,
    diagnostic: diagRes.rows[0] || null,
    work_report: reportRes.rows[0] || null,
    payment: payRes.rows[0] || null,
    used_parts: partsRes.rows,
  };
}

async function getDiagnosticForApproval(requestId: number, clientId: number) {
  const res = await pool.query(
    `SELECT d.diagnostic_id, d.approval_status, s.name AS status_name
     FROM request r
     JOIN status s ON s.status_id = r.status_id
     LEFT JOIN diagnostic d ON d.request_id = r.request_id
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );

  if (res.rows.length === 0) throw new AppError('Заявка не найдена', 404);

  const row = res.rows[0];
  if (!row.diagnostic_id) throw new AppError('Диагностика ещё не проведена', 400);
  if (['Готово', 'Оплачено', 'Выдано', 'Отменена'].includes(row.status_name)) {
    throw new AppError('Согласовать диагностику можно только по активной заявке', 400);
  }

  return row;
}

export async function approveDiagnostic(clientId: number, requestId: number) {
  await getDiagnosticForApproval(requestId, clientId);

  await pool.query(
    `UPDATE diagnostic
     SET approval_status = 'approved', approved_at = NOW(), client_comment = NULL
     WHERE request_id = $1`,
    [requestId]
  );

  return { status: 'ok' };
}

export async function rejectDiagnostic(clientId: number, requestId: number, comment: string) {
  const reason = (comment || '').trim();
  if (!reason) throw new AppError('Укажите причину отказа', 400);

  await getDiagnosticForApproval(requestId, clientId);

  await pool.query(
    `UPDATE diagnostic
     SET approval_status = 'rejected', approved_at = NULL,
         client_comment = $2, client_rejected_once = TRUE
     WHERE request_id = $1`,
    [requestId, reason]
  );

  return { status: 'ok' };
}

export async function withdrawRequest(clientId: number, requestId: number) {
  const res = await pool.query(
    `SELECT r.request_id, s.name AS status_name, d.client_rejected_once
     FROM request r
     JOIN status s ON s.status_id = r.status_id
     LEFT JOIN diagnostic d ON d.request_id = r.request_id
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );

  if (res.rows.length === 0) throw new AppError('Заявка не найдена', 404);

  const request = res.rows[0];
  if (request.status_name === 'Отменена') {
    throw new AppError('Заявка уже отменена', 400);
  }
  if (['Готово', 'Оплачено', 'Выдано'].includes(request.status_name)) {
    throw new AppError('Нельзя отозвать заявку на этом этапе', 400);
  }
  if (!request.client_rejected_once) {
    throw new AppError('Отозвать заявку можно только после отказа от рекомендаций мастера', 400);
  }

  await pool.query(
    `UPDATE request SET status_id = (SELECT status_id FROM status WHERE name = 'Отменена')
     WHERE request_id = $1`,
    [requestId]
  );

  return { status: 'ok' };
}

export async function cancelRequest(requestId: number, clientId: number) {
  const statusRes = await pool.query(`SELECT status_id FROM status WHERE name = 'Отменена' LIMIT 1`);
  const cancelStatusId = statusRes.rows[0].status_id;

  // Можно отменить только если заявка ещё не в работе и не завершена
  const check = await pool.query(
    `SELECT s.name FROM request r JOIN status s ON s.status_id = r.status_id
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );

  if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);
  const currentStatus = check.rows[0].name;

  if (['В работе', 'Готово', 'Оплачено', 'Выдано'].includes(currentStatus)) {
    throw new AppError('Нельзя отменить заявку на этом этапе', 400);
  }

  await pool.query(
    `UPDATE request SET status_id = $1 WHERE request_id = $2`,
    [cancelStatusId, requestId]
  );
}

export async function payRequest(clientId: number, requestId: number, data: { amount: number; method: string; }) {
  const check = await pool.query(
    `SELECT r.request_id, s.name AS status_name, r.total_cost
     FROM request r JOIN status s ON s.status_id = r.status_id 
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );
  
  if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);
  
  const req = check.rows[0];
  
  // 1. Проверка статуса (нельзя оплатить дважды)
  if (req.status_name === 'Оплачено' || req.status_name === 'Выдано') {
    throw new AppError('Заявка уже оплачена', 400);
  }
  if (req.status_name !== 'Готово') {
    throw new AppError('Оплатить можно только готовую заявку', 400);
  }
  
  // 2. Проверка суммы
  if (!req.total_cost || Number(req.total_cost) <= 0) {
    throw new AppError('Неверное значение суммы, обратитесь в сервисный центр', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // Обновляем статус (здесь сработает триггер в БД и создаст запись в NOTIFICATION)
    await client.query(
      `INSERT INTO payment (request_id, amount, method, status) VALUES ($1, $2, $3, 'completed')`,
      [requestId, data.amount, data.method]
    );
    await client.query(
      `UPDATE request SET status_id = (SELECT status_id FROM status WHERE name = 'Оплачено') WHERE request_id = $1`,
      [requestId]
    );
    await client.query('COMMIT');

    // Отправка письма клиенту
    const clientRes = await pool.query(
      'SELECT email, full_name FROM client WHERE client_id = $1',
      [clientId]
    );

    if (clientRes.rows.length > 0 && clientRes.rows[0].email) {
      const clientData = clientRes.rows[0];
      sendEmail(
        clientData.email,
        'Оплата прошла успешно',
        `Здравствуйте, ${clientData.full_name}! Ваша заявка №${requestId} успешно оплачена. Сумма: ${data.amount} BYN. Спасибо, что выбрали нас!`
      ).catch(err => console.error('Ошибка фоновой отправки:', err));
    }

    return { status: 'ok' };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function rateMaster(clientId: number, requestId: number, rating: number) {
  // проверяем, что заявка принадлежит клиенту, она оплачена и ещё не оценена
  const check = await pool.query(
    `SELECT r.master_id, r.rating, s.name AS status_name 
     FROM request r JOIN status s ON s.status_id = r.status_id 
     WHERE r.request_id = $1 AND r.client_id = $2`,
    [requestId, clientId]
  );

  if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);
  
  const req = check.rows[0];
  
  if (req.status_name !== 'Оплачено' && req.status_name !== 'Выдано') {
    throw new AppError('Оценить ремонт можно только после оплаты', 400);
  }
  
  if (req.rating !== null) {
    throw new AppError('Вы уже оценили эту работу', 400);
  }
  
  const masterId = req.master_id;
  if (!masterId) throw new AppError('Мастер не назначен', 400);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Сохраняем оценку в заявку
    await client.query(
      `UPDATE request SET rating = $1 WHERE request_id = $2`,
      [rating, requestId]
    );

    // 2. Обновляем рейтинг мастера (простое среднее)
    await client.query(
      `UPDATE master 
       SET rating = CASE 
         WHEN rating = 0 THEN $1 
         ELSE ROUND((rating + $1) / 2, 2) 
       END
       WHERE master_id = $2`,
      [rating, masterId]
    );

    await client.query('COMMIT');
    return { status: 'ok' };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  
  return { status: 'ok' };
}