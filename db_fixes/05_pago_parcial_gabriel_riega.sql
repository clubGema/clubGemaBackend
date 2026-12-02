-- Gabriel Riega (alumno 1228): adelantó S/ 100 (voucher Yape) pero el pago
-- 2549 se reportó y aprobó por S/ 180. Se corrige a S/ 100 y la cuenta 3781
-- queda PARCIAL con S/ 80 por regularizar. Las inscripciones siguen ACTIVO
-- (un abono parcial aprobado también activa).
BEGIN;
UPDATE pagos
SET monto_pagado = 100.00,
    notas_validacion = coalesce(notas_validacion,'') || ' | Corregido a S/ 100 (voucher real). Resta: S/ 80.00'
WHERE id = 2549 AND cuenta_id = 3781 AND monto_pagado = 180.00 AND estado_validacion = 'APROBADO'
RETURNING id, monto_pagado, notas_validacion;

UPDATE cuentas_por_cobrar SET estado = 'PARCIAL', actualizado_en = now()
WHERE id = 3781 AND alumno_id = 1228 AND estado = 'PAGADA'
RETURNING id, estado, monto_final;
COMMIT;
