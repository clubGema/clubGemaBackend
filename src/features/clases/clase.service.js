import { prisma } from '../../config/database.config.js';
import { ApiError } from '../../shared/utils/error.util.js';
import { formatFechaEs } from '../../shared/utils/date.util.js';
// 🎯 BL-005: el ciclo de deuda tiene que seguir a la clase real. La aritmética
// vive en shared/ porque la comparten el masivo, su reversión y el cron que
// sincroniza a los inscritos tardíos.
import {
  cargarCiclosVigentes,
  aplicarCorrimientoDeCiclo,
} from '../../shared/utils/reprogramacion-ciclo.util.js';

// ============================================================================
// FUNCIONES PRIVADAS DE APOYO
// ============================================================================

// La lógica de validación de colisiones ha sido simplificada y movida dentro de
// reprogramarMasivamente para permitir el flujo dinámico por cada alumno.

export const claseService = {
  reprogramarMasivamente: async ({ horario_origen_id, fecha_origen, motivo, usuario_admin_id }) => {
    const horarioOrigen = await prisma.horarios_clases.findUnique({
      where: { id: horario_origen_id },
      select: {
        hora_inicio: true,
        hora_fin: true,
        cancha_id: true,
        inscripciones: {
          where: { estado: 'ACTIVO' },
          select: { id: true, alumno_id: true, id_grupo_transaccion: true, fecha_inscripcion: true },
        },
      },
    });

    if (!horarioOrigen) throw new ApiError('Horario no encontrado', 404);
    const inscripcionesGrupo = horarioOrigen.inscripciones;
    if (inscripcionesGrupo.length === 0)
      throw new ApiError('No hay alumnos activos en este horario', 400);

    const fechaOrigenDate = new Date(fecha_origen);
    fechaOrigenDate.setUTCHours(12, 0, 0, 0);
    const dateOrigenStr = formatFechaEs(fechaOrigenDate);

    const reprogramacionPrevia = await prisma.reprogramaciones_clases.findFirst({
      where: {
        horario_id: horario_origen_id,
        fecha_origen: fechaOrigenDate,
        estado: 'ACTIVO'
      }
    });

    if (reprogramacionPrevia) {
      throw new ApiError(`El bloque del ${dateOrigenStr} ya fue reprogramado previamente.`, 400);
    }

    const importUUID = await import('node:crypto');
    const grupo_uuid = importUUID.randomUUID();

    const calcularSiguienteDia = (desdeFecha, diasValidos) => {
      const next = new Date(desdeFecha);
      next.setUTCHours(12, 0, 0, 0);

      for (let i = 1; i <= 31; i++) {
        // Max 1 mes de busqueda
        next.setUTCDate(next.getUTCDate() + 1);
        const diaSemana = next.getUTCDay() === 0 ? 7 : next.getUTCDay();
        if (diasValidos.includes(diaSemana)) return next;
      }
      return next;
    };

    return await prisma.$transaction(
      async (tx) => {
        const inscripcionIds = inscripcionesGrupo.map((i) => i.id);

        const todosLosFeriados = await tx.feriados.findMany({ where: { activo: true } });
        const esFeriado = todosLosFeriados.some(
          (f) =>
            f.fecha.getUTCDate() === fechaOrigenDate.getUTCDate() &&
            f.fecha.getUTCMonth() === fechaOrigenDate.getUTCMonth()
        );

        if (esFeriado) {
          await tx.registros_asistencia.updateMany({
            where: { inscripcion_id: { in: inscripcionIds }, fecha: fechaOrigenDate },
            data: {
              estado: 'CANCELADO',
              comentario: `Clase cancelada por feriado oficial: ${motivo}`,
            },
          });
          return {
            total_procesados: inscripcionesGrupo.length,
            mensaje: `Feriado detectado (${dateOrigenStr}). Se cancelaron las clases.`,
            es_feriado: true,
          };
        }

        const reprogramacion = await tx.reprogramaciones_clases.create({
          data: {
            horario_id: horario_origen_id,
            fecha_origen: fechaOrigenDate,
            fecha_destino: fechaOrigenDate,
            hora_inicio_destino:
              horarioOrigen.hora_inicio.getUTCHours().toString().padStart(2, '0') +
              ':' +
              horarioOrigen.hora_inicio.getUTCMinutes().toString().padStart(2, '0'),
            hora_fin_destino:
              horarioOrigen.hora_fin.getUTCHours().toString().padStart(2, '0') +
              ':' +
              horarioOrigen.hora_fin.getUTCMinutes().toString().padStart(2, '0'),
            motivo: motivo,
            creado_por: usuario_admin_id,
            es_masiva: true,
            estado: 'ACTIVO',
            grupo_uuid: grupo_uuid,
          },
        });

        // =================================================================
        // 🎯 BL-005: PRE-PASS, OBLIGATORIAMENTE ANTES DE MARCAR EL ORIGEN.
        //
        // Hay que saber si la clase que se mueve era la PRIMERA del ciclo de
        // cada alumno. En cuanto el updateMany de abajo la deja en
        // 'REPROGRAMADO' deja de contar como clase del ciclo y la respuesta se
        // pierde. Son DOS consultas para todo el lote, no N+1.
        // =================================================================
        // Solo se repone la clase a quien de verdad la tenía en esa fecha. Antes
        // se creaba la reposición a TODA inscripción ACTIVO del horario, aunque
        // su ciclo ya hubiera terminado o aún no empezara (alumno con reposición
        // fantasma en una inscripción que luego se finaliza).
        const registrosOrigen = await tx.registros_asistencia.findMany({
          where: { inscripcion_id: { in: inscripcionIds }, fecha: fechaOrigenDate },
          select: { inscripcion_id: true },
        });
        const conClaseEseDia = new Set(registrosOrigen.map((r) => r.inscripcion_id));
        const inscripcionesAfectadas = inscripcionesGrupo.filter((i) => conClaseEseDia.has(i.id));

        const ciclos = await cargarCiclosVigentes(tx, inscripcionIds);
        let ciclosAjustados = 0;

        await tx.registros_asistencia.updateMany({
          where: { inscripcion_id: { in: inscripcionIds }, fecha: fechaOrigenDate },
          data: {
            estado: 'REPROGRAMADO',
            reprogramacion_clase_id: reprogramacion.id,
            comentario: `Movido al final del ciclo por ${motivo}`,
          },
        });

        for (const ins of inscripcionesAfectadas) {
          const susInscripciones = await tx.inscripciones.findMany({
            where: { alumno_id: ins.alumno_id, estado: 'ACTIVO' },
            select: { horario_id: true, horarios_clases: { select: { dia_semana: true } }, registros_asistencia: true },
          });
          const diasDelAlumno = [
            ...new Set(susInscripciones.map((s) => s.horarios_clases.dia_semana)),
          ];

          const registrosAsist = susInscripciones.flatMap(i => i.registros_asistencia.map(r => r.fecha))
          const ultimaClase = new Date(Math.max(...registrosAsist));

          const fechaFinOriginal = new Date(ultimaClase);
          const fechaReposicion = calcularSiguienteDia(fechaFinOriginal, diasDelAlumno);
          const dateReposicionStr = formatFechaEs(fechaReposicion);

          await tx.registros_asistencia.create({
            data: {
              inscripcion_id: ins.id,
              fecha: fechaReposicion,
              fecha_original: fechaOrigenDate,
              estado: 'PENDIENTE',
              reprogramacion_clase_id: reprogramacion.id,
              comentario: `Reposición de clase (${dateOrigenStr}) [NO_RECUPERABLE]. Motivo: ${motivo}`,
            },
          });

          await aplicarCorrimientoDeCiclo(tx, {
            link: ciclos.get(ins.id).link,
            nuevoFin: fechaReposicion,
          });
          ciclosAjustados += 1;

          await tx.notificaciones.create({
            data: {
              alumno_id: ins.alumno_id,
              titulo: '🚨 Clase Reprogramada',
              mensaje: `Tu sesión del ${dateOrigenStr} se movió al ${dateReposicionStr} al igual que la fecha de corte.`,
              tipo: 'ALERTA',
              categoria: 'CLASES',
            },
          });
        }

        // 🚩 REGLA DE ORO: las llaves de este objeto NO cambian (el frontend ya
        // las consume). El dato de BL-005 viaja DENTRO del string `mensaje`.
        return {
          total_procesados: inscripcionesAfectadas.length,
          reprogramacion_id: reprogramacion.id,
          grupo_uuid: grupo_uuid,
          mensaje:
            ciclosAjustados > 0
              ? `Reprogramación dinámica exitosa basada en el horario de cada alumno. Se ajustó el inicio de ciclo de ${ciclosAjustados} alumno(s) cuya primera clase fue reprogramada.`
              : 'Reprogramación dinámica exitosa basada en el horario de cada alumno.',
        };
      },
      {
        timeout: 60000,
      }
    );
  },

  /**
   * Obtiene la lista de reprogramaciones masivas activas
   */
  obtenerMasivasActivas: async () => {
    const data = await prisma.reprogramaciones_clases.findMany({
      where: { es_masiva: true, estado: 'ACTIVO' },
      orderBy: { creado_en: 'desc' },
      include: {
        horarios_clases: {
          include: {
            canchas: { select: { nombre: true, sedes: { select: { nombre: true } } } },
            niveles_entrenamiento: { select: { nombre: true } },
          },
        },
        usuarios: { select: { nombres: true, apellidos: true } },
        _count: { select: { registros_asistencia: true } },
      },
    });

    // Dividimos entre 2 porque ahora guardamos el original (REPROGRAMADO) y el nuevo (PENDIENTE)
    return data.map((item) => ({
      ...item,
      _count: {
        ...item._count,
        registros_asistencia: Math.round(item._count.registros_asistencia / 2),
      },
    }));
  },

  /**
   * Obtiene el detalle de una clase específica (horario)
   */
  obtenerDetalleClase: async (horario_id) => {
    const horario = await prisma.horarios_clases.findUnique({
      where: { id: Number(horario_id) },
      select: {
        id: true,
        dia_semana: true,
        hora_inicio: true,
        hora_fin: true,
        capacidad_max: true,
        canchas: {
          select: { nombre: true, sedes: { select: { nombre: true } } },
        },
        coordinadores: {
          select: {
            usuarios: { select: { nombres: true, apellidos: true } },
          },
        },
        niveles_entrenamiento: { select: { nombre: true } },
        inscripciones: {
          where: { estado: 'ACTIVO' },
          select: {
            id: true,
            alumnos: {
              select: {
                usuario_id: true,
                usuarios: { select: { id: true, nombres: true, apellidos: true, email: true } },
              },
            },
          },
        },
      },
    });

    if (!horario) throw new ApiError('Horario no encontrado', 404);

    return {
      id: horario.id,
      dia_semana: horario.dia_semana,
      hora_inicio: horario.hora_inicio.toISOString().substring(11, 16),
      hora_fin: horario.hora_fin.toISOString().substring(11, 16),
      cancha: `${horario.canchas.nombre} - ${horario.canchas.sedes.nombre}`,
      coordinador: horario.coordinadores
        ? `${horario.coordinadores.usuarios.nombres} ${horario.coordinadores.usuarios.apellidos}`
        : 'Sin asignar',
      nivel: horario.niveles_entrenamiento.nombre,
      total_inscritos: horario.inscripciones.length,
      capacidad_maxima: horario.capacidad_max,
      alumnos_inscritos: horario.inscripciones.map((ins) => ({
        inscripcion_id: ins.id,
        alumno_id: ins.alumnos.usuario_id,
        nombre_completo: `${ins.alumnos.usuarios.nombres} ${ins.alumnos.usuarios.apellidos}`,
        email: ins.alumnos.usuarios.email,
      })),
    };
  },

  /**
   * Obtiene las fechas únicas disponibles (ya generadas en registros_asistencia) para un horario específico,
   * excluyendo aquellas fechas que ya hayan sido reprogramadas masivamente.
   */
  obtenerFechasDisponibles: async (horario_id) => {
    const horario = await prisma.horarios_clases.findUnique({
      where: { id: Number(horario_id) },
    });

    if (!horario) return [];

    const diasPermitidos = [horario.dia_semana];
    const fechasDisponibles = [];

    const hoy = new Date();
    let fechaActual = new Date();
    fechaActual.setHours(0, 0, 0, 0);

    const fechaLimite = new Date();
    fechaLimite.setMonth(hoy.getMonth() + 3);

    while (fechaActual <= fechaLimite) {
      let diaSemanaJS = fechaActual.getDay();

      if (diaSemanaJS === 0) diaSemanaJS = 7;

      if (diasPermitidos.includes(diaSemanaJS)) {
        const año = fechaActual.getFullYear();
        const mes = String(fechaActual.getMonth() + 1).padStart(2, '0');
        const dia = String(fechaActual.getDate()).padStart(2, '0');

        fechasDisponibles.push(`${año}-${mes}-${dia}`);
      }

      fechaActual.setDate(fechaActual.getDate() + 1);
    }

    return fechasDisponibles;
  },
  obtenerFechasPasadas: async (horario_id) => {
    const horario = await prisma.horarios_clases.findUnique({
      where: { id: Number(horario_id) },
    });

    if (!horario) return [];

    const diasPermitidos = [horario.dia_semana];
    const fechasDisponibles = [];

    // 1. El límite es el final del día de HOY
    const fechaLimite = new Date();
    fechaLimite.setHours(23, 59, 59, 999);

    // 2. El punto de inicio es hace EXACTAMENTE 2 MESES atrás
    let fechaActual = new Date();
    fechaActual.setMonth(fechaActual.getMonth() - 2);
    fechaActual.setHours(0, 0, 0, 0);

    // 3. El bucle que recorre día por día desde hace 2 meses hasta hoy
    while (fechaActual <= fechaLimite) {
      let diaSemanaJS = fechaActual.getDay();
      if (diaSemanaJS === 0) diaSemanaJS = 7; // Convertir domingo a 7

      if (diasPermitidos.includes(diaSemanaJS)) {
        const año = fechaActual.getFullYear();
        const mes = String(fechaActual.getMonth() + 1).padStart(2, '0');
        const dia = String(fechaActual.getDate()).padStart(2, '0');

        // 🔥 TRUCO: Usamos unshift() en lugar de push()
        // Esto hace que las fechas se agreguen al inicio del arreglo.
        // Así, el select en tu frontend mostrará el martes pasado arriba del todo, 
        // y el martes de hace 2 meses hasta abajo.
        fechasDisponibles.unshift(`${año}-${mes}-${dia}`);
      }

      // Avanzar un día
      fechaActual.setDate(fechaActual.getDate() + 1);
    }

    return fechasDisponibles;
  },

  /**
   * Obtiene la lista de horarios que tienen al menos un registro de asistencia generado,
   * para filtrar el selector de la reprogramación masiva.
   */
  obtenerHorariosConAsistencia: async () => {
    const horarios = await prisma.horarios_clases.findMany({
      where: {
        activo: true,
        inscripciones: {
          some: {
            estado: 'ACTIVO',
            registros_asistencia: {
              some: {
                estado: { not: 'REPROGRAMADO' },
              },
            },
          },
        },
      },
      select: {
        id: true,
        dia_semana: true,
        hora_inicio: true,
        hora_fin: true,
        canchas: {
          select: {
            nombre: true,
            sedes: { select: { nombre: true } },
          },
        },
        niveles_entrenamiento: { select: { nombre: true } },
      },
      orderBy: [{ dia_semana: 'asc' }, { hora_inicio: 'asc' }],
    });

    return horarios.map((h) => ({
      id: h.id,
      dia_semana: h.dia_semana,
      hora_inicio:
        h.hora_inicio.getUTCHours().toString().padStart(2, '0') +
        ':' +
        h.hora_inicio.getUTCMinutes().toString().padStart(2, '0'),
      hora_fin:
        h.hora_fin.getUTCHours().toString().padStart(2, '0') +
        ':' +
        h.hora_fin.getUTCMinutes().toString().padStart(2, '0'),
      nivel: { nombre: h.niveles_entrenamiento.nombre },
      cancha: {
        nombre: h.canchas.nombre,
        sede: { nombre: h.canchas.sedes.nombre },
      },
    }));
  },
};
