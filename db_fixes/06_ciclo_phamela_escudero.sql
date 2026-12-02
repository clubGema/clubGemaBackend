-- Phamela Escudero (alumno 1176), paquete lun+mié Jesús María (cuenta 3643).
-- Tras el cambio de horario desde Pueblo Libre, los links quedaron con fin
-- 30/11 (lun) y 02/12 (mié), pero su última clase real es el 09/12 (la del
-- 11/11 se reprogramó por corte de luz). El cron la finalizó y le avisó la
-- renovación antes de tiempo. Se corre el fin del paquete al 09/12 y se
-- reactivan sus dos inscripciones.
BEGIN;
UPDATE inscripciones_deudas_link SET fecha_fin_ciclo = '2026-12-09'
WHERE cuenta_id = 3643 AND inscripcion_id IN (6999, 7000) AND fecha_fin_ciclo < '2026-12-09'
RETURNING id, inscripcion_id, fecha_inicio_ciclo, fecha_fin_ciclo;

UPDATE inscripciones SET estado = 'ACTIVO', actualizado_en = now()
WHERE id IN (6999, 7000) AND alumno_id = 1176 AND estado = 'FINALIZADO'
RETURNING id, estado;
COMMIT;
