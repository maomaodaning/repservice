//masterService.ts
import { pool } from '../db/pool';
import { AppError } from '../middleware/errorHandler';
import { sendEmail } from '../services/mailService';

export async function getMasterRequests(masterId: number, statusName?: string) {
  let query = `
    SELECT r.request_id, r.created_at, r.problem_description,
           s.name AS status_name,
           d.type AS device_type, d.brand AS device_brand, d.model AS device_model,
           (SELECT COUNT(*) FROM diagnostic WHERE request_id = r.request_id) > 0 AS has_diagnostic,
           (SELECT COUNT(*) FROM work_report WHERE request_id = r.request_id) > 0 AS has_report,
           
           -- Подтягиваем данные диагностики
           diag.result AS diag_result,
           diag.recommended_actions AS diag_actions,
           diag.estimated_cost AS diag_cost,
           diag.approval_status AS diag_approval_status,
           diag.client_comment AS diag_client_comment,
           
           -- Подтягиваем данные отчета
           wr.work_description AS report_description,
           wr.labor_cost AS report_cost

    FROM request r
    JOIN status s ON s.status_id = r.status_id
    JOIN device d ON d.device_id = r.device_id
    LEFT JOIN diagnostic diag ON diag.request_id = r.request_id
    LEFT JOIN work_report wr ON wr.request_id = r.request_id
    WHERE r.master_id = $1 AND s.name != 'Выдано'
  `;
  
  const params: any[] = [masterId];

  if (statusName) {
    query += ` AND s.name = $2`;
    params.push(statusName);
  }

  query += ` ORDER BY r.created_at DESC`;
  const result = await pool.query(query, params);
  return result.rows;
}

export async function createDiagnostic(masterId: number, requestId: number, data: {
  result: string;
  recommended_actions?: string;
  estimated_cost?: number;
}) {
  // Нельзя менять, если заявка завершена
  const statusCheck = await pool.query(
    `SELECT s.name FROM request r JOIN status s ON s.status_id = r.status_id WHERE r.request_id = $1`,
    [requestId]
  );
  if (statusCheck.rows.length > 0 && ['Готово', 'Оплачено', 'Выдано', 'Отменена'].includes(statusCheck.rows[0].name)) {
    throw new AppError('Нельзя изменить диагностику: работа по заявке завершена', 400);
  }

  const check = await pool.query(
    'SELECT request_id FROM request WHERE request_id = $1 AND master_id = $2',
    [requestId, masterId]
  );
  if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);

  // Проверяем, есть ли уже диагностика
  const exists = await pool.query('SELECT diagnostic_id FROM diagnostic WHERE request_id = $1', [requestId]);

  let res;
  if (exists.rows.length > 0) {
    // Если есть — обновляем
    res = await pool.query(
      `UPDATE diagnostic 
       SET result = $1, recommended_actions = $2, estimated_cost = $3, diagnostic_date = CURRENT_TIMESTAMP,
           approval_status = 'pending', approved_at = NULL
       WHERE request_id = $4 RETURNING *`,
      [data.result, data.recommended_actions || null, data.estimated_cost || null, requestId]
    );
  } else {
    // Если нет — создаем
    res = await pool.query(
      `INSERT INTO diagnostic (request_id, result, recommended_actions, estimated_cost, approval_status)
       VALUES ($1, $2, $3, $4, 'pending') RETURNING *`,
      [requestId, data.result, data.recommended_actions || null, data.estimated_cost || null]
    );
  }

  // Каждый раз после сохранения диагностики просим клиента подтвердить рекомендации
  const clientRes = await pool.query(
    `SELECT c.email, c.full_name
     FROM request r JOIN client c ON c.client_id = r.client_id
     WHERE r.request_id = $1`,
    [requestId]
  );

  if (clientRes.rows.length > 0 && clientRes.rows[0].email) {
    const client = clientRes.rows[0];
    const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
    const estimatedCost = data.estimated_cost !== undefined && data.estimated_cost !== null
      ? `${data.estimated_cost} BYN`
      : 'не указана';

    sendEmail(
      client.email,
      `Требуется согласование диагностики по заявке №${requestId}`,
      `Здравствуйте, ${client.full_name}!\n\n` +
        `Мастер сохранил диагностику по заявке №${requestId}, и требуется ваше согласование рекомендаций.\n\n` +
        `Результат диагностики: ${data.result}\n` +
        `Рекомендации: ${data.recommended_actions || '—'}\n` +
        `Предварительная стоимость: ${estimatedCost}\n\n` +
        `Перейдите в личный кабинет и подтвердите рекомендации: ${appUrl}/requests.html`
    ).catch(err => console.error('Ошибка фоновой отправки письма о диагностике:', err));
  }

  return res.rows[0];
}

export async function updateStatus(masterId: number, requestId: number, statusName: string) {
  const check = await pool.query(
    'SELECT request_id FROM request WHERE request_id = $1 AND master_id = $2',
    [requestId, masterId]
  );
  if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);

  const currentStatusRes = await pool.query(
    `SELECT s.name FROM request r JOIN status s ON s.status_id = r.status_id WHERE r.request_id = $1`,
    [requestId]
  );
  if (currentStatusRes.rows[0]?.name === 'Отменена') {
    throw new AppError('Заявка отозвана клиентом, работа по ней прекращена', 400);
  }

  const statusRes = await pool.query('SELECT status_id FROM status WHERE name = $1', [statusName]);
  if (statusRes.rows.length === 0) throw new AppError('Статус не найден', 400);
  const statusId = statusRes.rows[0].status_id;

  // НОВАЯ ПРОВЕРКА: если ставим "Готово", проверяем согласование диагностики, отчёт и стоимость
  if (statusName === 'Готово') {
    const diagRes = await pool.query(
      'SELECT approval_status FROM diagnostic WHERE request_id = $1',
      [requestId]
    );
    if (diagRes.rows.length === 0 || diagRes.rows[0].approval_status !== 'approved') {
      throw new AppError('Нельзя завершить ремонт: клиент не согласовал диагностику', 400);
    }

    const reportRes = await pool.query(
      'SELECT labor_cost FROM work_report WHERE request_id = $1',
      [requestId]
    );
    
    // Если отчёта нет ИЛИ стоимость не указана (null) ИЛИ она <= 0
    if (reportRes.rows.length === 0 || !reportRes.rows[0].labor_cost || Number(reportRes.rows[0].labor_cost) <= 0) {
      throw new AppError('Нельзя завершить ремонт без указания стоимости работ. Сначала внесите отчёт.', 400);
    }
  }

  let completedAtSql = '';
  if (statusName === 'Готово') {
    completedAtSql = ', completed_at = NOW()';
  }

  const res = await pool.query(
    `UPDATE request SET status_id = $1 ${completedAtSql} WHERE request_id = $2 RETURNING request_id`,
    [statusId, requestId]
  );

  // Отправка письма клиенту
  if (statusName === 'Готово') {
    // Получаем email клиента
    const clientRes = await pool.query(
      `SELECT c.email, c.full_name FROM request r 
       JOIN client c ON c.client_id = r.client_id 
       WHERE r.request_id = $1`,
      [requestId]
    );

    if (clientRes.rows.length > 0 && clientRes.rows[0].email) {
      const client = clientRes.rows[0];
      // Вызываем функцию БЕЗ await, чтобы не задерживать ответ пользователю
      sendEmail(
        client.email,
        'Ваш ремонт готов!',
        `Здравствуйте, ${client.full_name}! Ваша заявка №${requestId} готова. Пожалуйста, перейдите в личный кабинет для оплаты.`
      ).catch(err => console.error('Ошибка фоновой отправки:', err));
    }
  }

  return res.rows[0];
}

export async function createReport(masterId: number, requestId: number, data: {
  work_description: string;
  labor_cost: number;
  parts: { part_id: number; quantity: number }[];
}) {
  // Нельзя менять, если заявка завершена
  const statusCheck = await pool.query(
    `SELECT s.name FROM request r JOIN status s ON s.status_id = r.status_id WHERE r.request_id = $1`,
    [requestId]
  );
  if (statusCheck.rows.length > 0 && ['Готово', 'Оплачено', 'Выдано', 'Отменена'].includes(statusCheck.rows[0].name)) {
    throw new AppError('Нельзя изменить отчет: работа по заявке завершена', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const check = await client.query(
      'SELECT request_id FROM request WHERE request_id = $1 AND master_id = $2',
      [requestId, masterId]
    );
    if (check.rows.length === 0) throw new AppError('Заявка не найдена', 404);

    // Отчёт можно составлять только после согласования диагностики клиентом
    const diagCheck = await client.query(
      'SELECT approval_status FROM diagnostic WHERE request_id = $1',
      [requestId]
    );
    if (diagCheck.rows.length === 0) {
      throw new AppError('Сначала проведите диагностику', 400);
    }
    if (diagCheck.rows[0].approval_status !== 'approved') {
      throw new AppError('Клиент ещё не согласовал рекомендации и предварительную стоимость', 400);
    }

    const exists = await client.query('SELECT report_id FROM work_report WHERE request_id = $1', [requestId]);

    let res;
    if (exists.rows.length > 0) {
      // Обновляем текст и стоимость
      res = await client.query(
        `UPDATE work_report 
         SET work_description = $1, labor_cost = $2, report_date = CURRENT_TIMESTAMP
         WHERE request_id = $3 RETURNING *`,
        [data.work_description, data.labor_cost, requestId]
      );
    } else {
      // Создаем новый отчет
      res = await client.query(
        `INSERT INTO work_report (request_id, master_id, work_description, labor_cost)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [requestId, masterId, data.work_description, data.labor_cost]
      );
    }

    // === НОВАЯ ЛОГИКА ДЛЯ ЗАПЧАСТЕЙ ===
    
    // 1. Получаем список старых запчастей, которые были списаны ранее (если отчет редактируется)
    const oldPartsRes = await client.query(
      'SELECT part_id, quantity FROM request_part WHERE request_id = $1',
      [requestId]
    );

    // 2. Возвращаем их количество обратно на склад
    for (const oldPart of oldPartsRes.rows) {
      await client.query(
        'UPDATE part SET quantity = quantity + $1 WHERE part_id = $2',
        [oldPart.quantity, oldPart.part_id]
      );
    }

    // 3. Удаляем старые связи из request_part
    await client.query('DELETE FROM request_part WHERE request_id = $1', [requestId]);

    // 4. Записываем новые запчасти (триггер trg_check_part_stock снова спишет их со склада)
    if (data.parts && data.parts.length > 0) {
      for (const item of data.parts) {
        const partRes = await client.query(
          'SELECT quantity, price, name FROM part WHERE part_id = $1 FOR UPDATE',
          [item.part_id]
        );
        
        if (partRes.rows.length === 0) throw new AppError(`Запчасть с ID ${item.part_id} не найдена`, 404);
        const part = partRes.rows[0];
        if (part.quantity < item.quantity) {
          throw new AppError(`Недостаточно запчастей "${part.name}" на складе (осталось: ${part.quantity})`, 400);
        }

        await client.query(
          `INSERT INTO request_part (request_id, part_id, quantity, price_at_moment)
           VALUES ($1, $2, $3, $4)`,
          [requestId, item.part_id, item.quantity, part.price]
        );
      }
    }

    // Пересчитываем стоимость
    const totalCostRes = await client.query(
      'SELECT fn_calculate_request_total_cost($1) AS total_cost',
      [requestId]
    );
    const calculatedTotalCost = totalCostRes.rows[0].total_cost;

    await client.query(
      'UPDATE request SET total_cost = $1 WHERE request_id = $2',
      [calculatedTotalCost, requestId]
    );

    await client.query('COMMIT');
    return res.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getMasterReports(masterId: number) {
  const query = `
    SELECT 
      wr.report_id,
      wr.report_date,
      wr.work_description,
      wr.labor_cost,
      r.request_id,
      r.problem_description,
      d.type AS device_type,
      d.brand AS device_brand,
      s.name AS status_name
    FROM work_report wr
    JOIN request r ON r.request_id = wr.request_id
    JOIN device d ON d.device_id = r.device_id
    JOIN status s ON s.status_id = r.status_id
    WHERE wr.master_id = $1
    ORDER BY wr.report_date DESC
  `;
  const result = await pool.query(query, [masterId]);
  return result.rows;
}