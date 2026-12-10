-- Reposiciones fantasma creadas por las reprogramaciones masivas 49-55
-- (cierres del 09/12, 16/12 y 17/12). Se crearon a alumnos que NO tenian clase
-- en la fecha cerrada (su ciclo ya habia terminado o aun no empezaba) y ademas
-- alargaron su fin de ciclo hasta la fecha de la reposicion.
--
-- Solo se borran las de alumnos que, sin la reposicion, ya completan las clases
-- de su paquete. Se MANTIENEN:
--   25275 Bruno Ramos (le falta la clase del 08/12; la reposicion la compensa)
--   25266 Maria del Rosario Mendoza (paquete con clases incompletas)
-- No se toca 23410 (Jazmin Huallpa, reprogramacion 44 de octubre: caso distinto).
BEGIN;

CREATE TABLE IF NOT EXISTS _respaldo_reposiciones_fantasma AS
SELECT * FROM registros_asistencia WHERE false;

CREATE TEMP TABLE _fantasmas AS
SELECT a.id, a.inscripcion_id, a.fecha
FROM registros_asistencia a
WHERE a.id IN (25221,25223,25225,25230,25231,25234,25219,25285,25252,25254,25269,
               25272,25261,25248,25243,25253,25262,25264,25279,25263,25278,25267,
               25250,25256,25249)
  AND a.estado = 'PENDIENTE'
  AND a.reprogramacion_clase_id BETWEEN 49 AND 55;

INSERT INTO _respaldo_reposiciones_fantasma
SELECT a.* FROM registros_asistencia a JOIN _fantasmas f ON f.id = a.id;

-- Fin de ciclo: los links que la reposicion alargo vuelven a la ultima clase real del paquete.
UPDATE inscripciones_deudas_link l
SET fecha_fin_ciclo = sub.ultima_real
FROM (
  SELECT f.id AS reg_id, f.fecha, lk.cuenta_id,
         (SELECT max(r.fecha)
            FROM registros_asistencia r
            JOIN inscripciones_deudas_link l2 ON l2.inscripcion_id = r.inscripcion_id
           WHERE l2.cuenta_id = lk.cuenta_id
             AND r.fecha >= l2.fecha_inicio_ciclo
             AND r.id NOT IN (SELECT id FROM _fantasmas)
             AND r.estado IN ('PROGRAMADA','PENDIENTE','PRESENTE','FALTA','JUSTIFICADO_LESION')) AS ultima_real
  FROM _fantasmas f
  JOIN LATERAL (SELECT cuenta_id FROM inscripciones_deudas_link
                 WHERE inscripcion_id = f.inscripcion_id ORDER BY id DESC LIMIT 1) lk ON true
) sub
WHERE l.cuenta_id = sub.cuenta_id
  AND l.fecha_fin_ciclo = sub.fecha
  AND sub.ultima_real IS NOT NULL;

DELETE FROM registros_asistencia WHERE id IN (SELECT id FROM _fantasmas);

COMMIT;
