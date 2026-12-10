-- Giancarlo Sanchez (alumno 978): reposicion fantasma creada por la reprogramacion 52
-- (clase del 16/12 cancelada) en su inscripcion 6957, cuyo ciclo ya habia terminado
-- el 07/12. Su reposicion correcta es la del 05/01 (inscripcion 7145).
BEGIN;
DELETE FROM registros_asistencia
WHERE id = 25242 AND inscripcion_id = 6957 AND estado = 'PENDIENTE' AND reprogramacion_clase_id = 52;
COMMIT;
