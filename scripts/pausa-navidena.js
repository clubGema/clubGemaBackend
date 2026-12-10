/**
 * Pausa navideña (reprogramación masiva por RANGO de fechas).
 *
 * Uso:
 *   node scripts/pausa-navidena.js            -> simulación (no guarda nada) + reporte CSV
 *   node scripts/pausa-navidena.js --aplicar  -> aplica los cambios
 *
 * Qué hace, por cada inscripción ACTIVO con clases dentro del rango:
 *   1. Toma sus clases pendientes (PROGRAMADA / PENDIENTE) desde el inicio de la
 *      pausa en adelante, incluidas las de un ciclo ya renovado.
 *   2. Las vuelve a poner, en el mismo orden, en su mismo día de la semana a
 *      partir del fin de la pausa, saltando feriados y fechas ocupadas. Así cada
 *      alumno conserva su cantidad de clases (no pierde ninguna) y nada cae en
 *      la pausa.
 *      - Clase dentro de la pausa: queda REPROGRAMADO y se crea su reposición.
 *      - Clase posterior a la pausa: se corre de fecha (sigue siendo la misma).
 *   3. Corre inicio/fin de cada ciclo afectado (inscripciones_deudas_link) a sus
 *      nuevas fechas, para que el cron y los avisos usen la fecha correcta.
 *   4. Devuelve a PENDIENTE las recuperaciones agendadas dentro de la pausa.
 *   5. Notifica a cada alumno afectado.
 *   6. Guarda PAUSA_INICIO / PAUSA_FIN en parametros_sistema: desde ahí las
 *      inscripciones y renovaciones nuevas ya no generan clases en la pausa.
 *
 * Todo corre en UNA transacción: si algo falla no se guarda nada.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/config/database.config.js';

const PAUSA_INICIO = '2026-12-18';
const PAUSA_FIN = '2026-12-31';
const MOTIVO = 'Pausa navideña (18 al 31 de diciembre)';
const ADMIN_ID = 97; // usuario administrador que figura como autor
const APLICAR = process.argv.includes('--aplicar');

const ESTADOS_MOVIBLES = ['PROGRAMADA', 'PENDIENTE'];
const ESTADOS_VIGENTES = ['PROGRAMADA', 'PENDIENTE', 'PRESENTE', 'FALTA'];

// ---------- utilidades de fecha (todo en claves YYYY-MM-DD, sin zona horaria) ----------
const clave = (d) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));
const aFecha = (k) => new Date(`${k}T00:00:00.000Z`);
const sumarDias = (k, n) => {
  const d = aFecha(k);
  d.setUTCDate(d.getUTCDate() + n);
  return clave(d);
};
const diaSemana = (k) => {
  const d = aFecha(k).getUTCDay();
  return d === 0 ? 7 : d;
};
const enPausa = (k) => k >= PAUSA_INICIO && k <= PAUSA_FIN;
const ddmm = (k) => `${k.slice(8, 10)}/${k.slice(5, 7)}`;
const hhmm = (t) => t.toISOString().slice(11, 16);

class Simulacion extends Error {}

const ejecutar = async (tx) => {
  const feriados = new Set(
    (await tx.feriados.findMany({ where: { activo: true } })).map((f) => clave(f.fecha))
  );

  // Inscripciones con al menos una clase movible dentro de la pausa.
  const afectadasIds = (
    await tx.registros_asistencia.findMany({
      where: {
        fecha: { gte: aFecha(PAUSA_INICIO), lte: aFecha(PAUSA_FIN) },
        estado: { in: ESTADOS_MOVIBLES },
        inscripciones: { estado: 'ACTIVO' },
      },
      select: { inscripcion_id: true },
      distinct: ['inscripcion_id'],
    })
  ).map((r) => r.inscripcion_id);

  const inscripciones = await tx.inscripciones.findMany({
    where: { id: { in: afectadasIds } },
    include: {
      horarios_clases: true,
      registros_asistencia: true,
      inscripciones_deudas_link: true,
      alumnos: { include: { usuarios: { select: { nombres: true, apellidos: true } } } },
    },
  });

  const reprogramacionPorSlot = new Map(); // `${horario}|${fecha}` -> id
  const grupoUuid = randomUUID();
  const reporte = [];
  const porAlumno = new Map(); // alumno_id -> { nombre, perdidas, nuevoFin }

  for (const ins of inscripciones) {
    const h = ins.horarios_clases;
    const movibles = ins.registros_asistencia
      .filter((r) => ESTADOS_MOVIBLES.includes(r.estado) && clave(r.fecha) >= PAUSA_INICIO)
      .sort((a, b) => clave(a.fecha).localeCompare(clave(b.fecha)));
    const idsMovibles = new Set(movibles.map((r) => r.id));
    const ocupadas = new Set(
      ins.registros_asistencia.filter((r) => !idsMovibles.has(r.id)).map((r) => clave(r.fecha))
    );

    // Nuevas fechas: mismo día de la semana, desde el día siguiente a la pausa.
    const nuevas = [];
    let cursor = sumarDias(PAUSA_FIN, 1);
    while (diaSemana(cursor) !== h.dia_semana) cursor = sumarDias(cursor, 1);
    for (let guard = 0; nuevas.length < movibles.length && guard < 200; guard++) {
      if (!feriados.has(cursor) && !ocupadas.has(cursor) && !enPausa(cursor)) nuevas.push(cursor);
      cursor = sumarDias(cursor, 7);
    }
    if (nuevas.length < movibles.length) {
      throw new Error(`Inscripción ${ins.id}: no se hallaron fechas libres suficientes`);
    }

    const mapa = new Map(); // registro_id -> nueva clave
    movibles.forEach((r, i) => mapa.set(r.id, nuevas[i]));

    // 1) Clases posteriores a la pausa: se corren (de la más lejana a la más
    //    cercana, para no chocar con el índice único inscripcion+fecha).
    const posteriores = movibles.filter((r) => !enPausa(clave(r.fecha))).reverse();
    for (const r of posteriores) {
      const destino = mapa.get(r.id);
      if (destino === clave(r.fecha)) continue;
      await tx.registros_asistencia.update({
        where: { id: r.id },
        data: { fecha: aFecha(destino), fecha_original: r.fecha_original ?? r.fecha },
      });
    }

    // 2) Clases dentro de la pausa: REPROGRAMADO + reposición en la nueva fecha.
    const enRango = movibles.filter((r) => enPausa(clave(r.fecha)));
    for (const r of enRango) {
      const origen = clave(r.fecha);
      const destino = mapa.get(r.id);
      const slot = `${h.id}|${origen}`;
      if (!reprogramacionPorSlot.has(slot)) {
        const rp = await tx.reprogramaciones_clases.create({
          data: {
            horario_id: h.id,
            fecha_origen: aFecha(origen),
            fecha_destino: aFecha(origen),
            hora_inicio_destino: hhmm(h.hora_inicio),
            hora_fin_destino: hhmm(h.hora_fin),
            motivo: MOTIVO,
            creado_por: ADMIN_ID,
            es_masiva: true,
            estado: 'ACTIVO',
            grupo_uuid: grupoUuid,
          },
        });
        reprogramacionPorSlot.set(slot, rp.id);
      }
      const rpId = reprogramacionPorSlot.get(slot);
      await tx.registros_asistencia.update({
        where: { id: r.id },
        data: {
          estado: 'REPROGRAMADO',
          reprogramacion_clase_id: rpId,
          comentario: `Movido por ${MOTIVO}`,
        },
      });
      await tx.registros_asistencia.create({
        data: {
          inscripcion_id: ins.id,
          fecha: aFecha(destino),
          fecha_original: r.fecha,
          estado: r.estado, // PROGRAMADA sigue PROGRAMADA; una reposición PENDIENTE sigue PENDIENTE
          reprogramacion_clase_id: rpId,
          registrado_por: r.registrado_por,
          comentario: `Reposición de clase (${ddmm(origen)}) por ${MOTIVO}`,
        },
      });
    }

    // 3) Ciclos (links) afectados: inicio y fin pasan a sus nuevas fechas.
    const nuevaClave = (r) => mapa.get(r.id) ?? clave(r.fecha);
    for (const link of ins.inscripciones_deudas_link) {
      if (!link.fecha_inicio_ciclo || !link.fecha_fin_ciclo) continue;
      const ini = clave(link.fecha_inicio_ciclo);
      const fin = clave(link.fecha_fin_ciclo);
      if (fin < PAUSA_INICIO) continue;
      const miembros = ins.registros_asistencia.filter(
        (r) => ESTADOS_VIGENTES.includes(r.estado) && clave(r.fecha) >= ini && clave(r.fecha) <= fin
      );
      if (miembros.length === 0) continue;
      const fechas = miembros.map(nuevaClave).sort();
      const nuevoIni = ini >= PAUSA_INICIO ? fechas[0] : ini;
      const nuevoFin = fechas[fechas.length - 1];
      if (nuevoIni === ini && nuevoFin === fin) continue;
      await tx.inscripciones_deudas_link.update({
        where: { id: link.id },
        data: { fecha_inicio_ciclo: aFecha(nuevoIni), fecha_fin_ciclo: aFecha(nuevoFin) },
      });
    }

    const nombre = `${ins.alumnos?.usuarios?.nombres ?? ''} ${ins.alumnos?.usuarios?.apellidos ?? ''}`.trim();
    const ultimaNueva = nuevas[nuevas.length - 1];
    const acum = porAlumno.get(ins.alumno_id) ?? { nombre, perdidas: 0, nuevoFin: ultimaNueva };
    acum.perdidas += enRango.length;
    if (ultimaNueva > acum.nuevoFin) acum.nuevoFin = ultimaNueva;
    porAlumno.set(ins.alumno_id, acum);

    reporte.push({
      alumno_id: ins.alumno_id,
      alumno: nombre,
      inscripcion_id: ins.id,
      dia: h.dia_semana,
      hora: hhmm(h.hora_inicio),
      clases_en_pausa: enRango.map((r) => clave(r.fecha)).join(' '),
      clases_corridas: posteriores.length,
      antes: movibles.map((r) => clave(r.fecha)).join(' '),
      despues: nuevas.join(' '),
    });
  }

  // 4) Recuperaciones agendadas dentro de la pausa -> PENDIENTE (vuelven a agendarse).
  const recus = await tx.recuperaciones.findMany({
    where: {
      estado: 'PROGRAMADA',
      fecha_programada: { gte: aFecha(PAUSA_INICIO), lte: aFecha(PAUSA_FIN) },
    },
  });
  for (const rc of recus) {
    await tx.recuperaciones.update({
      where: { id: rc.id },
      data: { estado: 'PENDIENTE', fecha_programada: null, horario_destino_id: null },
    });
    await tx.notificaciones.create({
      data: {
        alumno_id: rc.alumno_id,
        titulo: 'Recuperación por reagendar',
        mensaje: `Tu recuperación del ${ddmm(clave(rc.fecha_programada))} cae en la pausa navideña (18 al 31 de diciembre). Vuelve a agendarla desde enero.`,
        tipo: 'INFO',
        categoria: 'SISTEMA',
      },
    });
  }

  // 5) Notificación a cada alumno.
  for (const [alumnoId, a] of porAlumno) {
    await tx.notificaciones.create({
      data: {
        alumno_id: alumnoId,
        titulo: 'Pausa navideña',
        mensaje:
          a.perdidas > 0
            ? `No hay clases del 18 al 31 de diciembre. Tus ${a.perdidas} clase(s) de esas fechas se pasaron al final de tu ciclo, que ahora termina el ${ddmm(a.nuevoFin)}.`
            : `No hay clases del 18 al 31 de diciembre. Tus clases siguientes se corrieron; tu ciclo ahora termina el ${ddmm(a.nuevoFin)}.`,
        tipo: 'INFO',
        categoria: 'SISTEMA',
      },
    });
  }

  // 6) Parámetros de la pausa para las inscripciones/renovaciones futuras.
  for (const [k, v, d] of [
    ['PAUSA_INICIO', PAUSA_INICIO, 'Inicio de la pausa de temporada (sin clases)'],
    ['PAUSA_FIN', PAUSA_FIN, 'Fin de la pausa de temporada (sin clases)'],
  ]) {
    await tx.parametros_sistema.upsert({
      where: { clave: k },
      update: { valor: v },
      create: { clave: k, valor: v, descripcion: d },
    });
  }

  // Verificación: no debe quedar ninguna clase movible dentro de la pausa.
  const restantes = await tx.registros_asistencia.count({
    where: {
      fecha: { gte: aFecha(PAUSA_INICIO), lte: aFecha(PAUSA_FIN) },
      estado: { in: ESTADOS_MOVIBLES },
      inscripciones: { estado: 'ACTIVO' },
    },
  });

  return { reporte, alumnos: porAlumno.size, recuperaciones: recus.length, slots: reprogramacionPorSlot.size, restantes };
};

const main = async () => {
  let resultado;
  try {
    await prisma.$transaction(
      async (tx) => {
        resultado = await ejecutar(tx);
        if (!APLICAR) throw new Simulacion();
      },
      { timeout: 120000, maxWait: 20000 }
    );
  } catch (e) {
    if (!(e instanceof Simulacion)) throw e;
  }

  const csv = [
    Object.keys(resultado.reporte[0] ?? { vacio: '' }).join(','),
    ...resultado.reporte.map((f) => Object.values(f).map((v) => `"${String(v).replaceAll('"', '""')}"`).join(',')),
  ].join('\n');
  const archivo = `../db_dumps/pausa_navidena_${APLICAR ? 'aplicado' : 'simulacion'}.csv`;
  fs.writeFileSync(archivo, csv);

  console.log(APLICAR ? 'APLICADO' : 'SIMULACIÓN (no se guardó nada)');
  console.log(`Inscripciones afectadas: ${resultado.reporte.length}`);
  console.log(`Alumnos notificados: ${resultado.alumnos}`);
  console.log(`Reprogramaciones (horario+fecha): ${resultado.slots}`);
  console.log(`Recuperaciones devueltas a PENDIENTE: ${resultado.recuperaciones}`);
  console.log(`Clases que siguen dentro de la pausa: ${resultado.restantes}`);
  console.log(`Reporte: ${archivo}`);
};

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
