-- ============================================================
-- Согласование диагностики клиентом
-- ============================================================

ALTER TABLE diagnostic
    ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) NOT NULL DEFAULT 'pending';

ALTER TABLE diagnostic
    ADD COLUMN IF NOT EXISTS client_comment TEXT;

ALTER TABLE diagnostic
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP;

ALTER TABLE diagnostic
    ADD COLUMN IF NOT EXISTS client_rejected_once BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_approval_status_check'
    ) THEN
        ALTER TABLE diagnostic
            ADD CONSTRAINT diagnostic_approval_status_check
            CHECK (approval_status IN ('pending', 'approved', 'rejected'));
    END IF;
END $$;

-- Диагностики, по которым отчёт уже был составлен, считаем согласованными,
-- чтобы не блокировать существующие заявки
UPDATE diagnostic d
SET approval_status = 'approved', approved_at = NOW()
WHERE d.approval_status = 'pending'
  AND EXISTS (
      SELECT 1 FROM work_report wr WHERE wr.request_id = d.request_id
  );

-- Если клиент уже отказывался, запоминаем это навсегда
UPDATE diagnostic
SET client_rejected_once = TRUE
WHERE approval_status = 'rejected';

-- Представление для клиента: добавляем статус согласования и комментарий отказа
CREATE OR REPLACE VIEW v_client_requests AS
SELECT
    r.request_id,
    r.client_id,
    r.created_at,
    r.completed_at,
    r.problem_description,
    r.total_cost,
    r.discount_percent,
    r.discount_amount,
    r.rating,
    s.name AS status_name,
    d.type AS device_type,
    d.brand AS device_brand,
    d.model AS device_model,
    d.serial_number,
    diag.diagnostic_id,
    diag.diagnostic_date,
    diag.result,
    diag.recommended_actions,
    diag.estimated_cost,
    wr.report_id,
    wr.report_date,
    wr.work_description,
    wr.labor_cost,
    diag.approval_status AS diagnostic_approval_status,
    diag.client_comment AS diagnostic_client_comment,
    diag.approved_at AS diagnostic_approved_at,
    diag.client_rejected_once AS diagnostic_client_rejected_once
FROM request r
JOIN status s ON s.status_id = r.status_id
JOIN device d ON d.device_id = r.device_id
LEFT JOIN diagnostic diag ON diag.request_id = r.request_id
LEFT JOIN work_report wr ON wr.request_id = r.request_id;
