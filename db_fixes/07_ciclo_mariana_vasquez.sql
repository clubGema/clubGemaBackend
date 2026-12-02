-- Mariana Vásquez (alumno 1147), cuenta 3467 (pagada 27/10). El 29/10 se le
-- cambió de horario con el código antiguo, que "corrió el ancla" del ciclo al
-- 05/11 y dejó un vencimiento derivado de +30 días (04/12). Sus clases reales
-- son 27/10 a 24/11 (9 clases, todas PRESENTE) y no hay más generadas. Se
-- alinea el ciclo a sus clases reales; el cron la finalizará y deberá renovar.
BEGIN;
UPDATE inscripciones_deudas_link
SET fecha_inicio_ciclo = '2026-10-27', fecha_fin_ciclo = '2026-11-24'
WHERE cuenta_id = 3467 AND inscripcion_id IN (6525, 6526)
  AND fecha_inicio_ciclo = '2026-11-05' AND fecha_fin_ciclo = '2026-12-04'
RETURNING id, inscripcion_id, fecha_inicio_ciclo, fecha_fin_ciclo;
COMMIT;
