import { claveDiaDesdeFecha } from './feriado.util.js';

/**
 * Pausa de temporada (ej. fiestas de fin de año): rango de fechas sin clases,
 * definido en parametros_sistema con PAUSA_INICIO y PAUSA_FIN (YYYY-MM-DD,
 * ambos inclusive). Las clases que se generan NO caen dentro del rango y
 * tampoco consumen cupo: el ciclo se corre hasta después de la pausa.
 *
 * Sin los dos parámetros (o con valores inválidos) no hay pausa.
 */
const FORMATO = /^\d{4}-\d{2}-\d{2}$/;

export const cargarPausa = async (cliente) => {
  const filas = await cliente.parametros_sistema.findMany({
    where: { clave: { in: ['PAUSA_INICIO', 'PAUSA_FIN'] } },
  });
  const valor = (clave) => filas.find((f) => f.clave === clave)?.valor?.trim();
  const inicio = valor('PAUSA_INICIO');
  const fin = valor('PAUSA_FIN');
  if (!FORMATO.test(inicio ?? '') || !FORMATO.test(fin ?? '') || inicio > fin) return null;
  return { inicio, fin };
};

export const estaEnPausa = (fecha, pausa) => {
  if (!pausa) return false;
  const clave = typeof fecha === 'string' ? fecha.slice(0, 10) : claveDiaDesdeFecha(fecha);
  return !!clave && clave >= pausa.inicio && clave <= pausa.fin;
};
