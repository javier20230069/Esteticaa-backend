// src/controllers/appointments.controller.ts
import { Request, Response } from 'express';
import { Pool, PoolClient } from 'pg';
import pool from '../config/db';
import { sendMail } from '../utils/mailer';

// Estados reales guardados en la base de datos
const VALID_DB_STATUSES = ['pending', 'confirmed', 'completed', 'canceled', 'no_show'];

// Orígenes permitidos
const VALID_ORIGINS = ['web', 'presencial'];

// Capacidad de atención de la estética
// Como actualmente trabajan 2 personas, se permiten máximo 2 citas al mismo tiempo.
const MAX_SIMULTANEOUS_APPOINTMENTS = 2;
const MIN_CLIENT_CANCEL_HOURS = 24;

type WeeklyDayConfig = {
  enabled: boolean;
  open: string;
  close: string;
};

type WeeklySchedule = Record<string, WeeklyDayConfig>;

type ScheduleSettings = {
  max_booking_days: number;
  max_simultaneous_appointments: number;
  slot_interval_minutes: number;
  weekly_schedule: WeeklySchedule;
};

type ScheduleBlockType = 'closed' | 'vacation' | 'special_hours';

type ScheduleBlock = {
  id: number;
  type: ScheduleBlockType;
  label: string;
  start_date: string;
  end_date: string;
  is_full_day: boolean;
  open_time: string | null;
  close_time: string | null;
  is_active: boolean;
};

type DaySchedule = {
  isOpen: boolean;
  open?: string;
  close?: string;
  reason: string;
  source: 'weekly' | 'special_hours' | 'closed' | 'vacation';
  settings: ScheduleSettings;
  block?: ScheduleBlock;
};

const DEFAULT_WEEKLY_SCHEDULE: WeeklySchedule = {
  '0': { enabled: false, open: '09:00', close: '19:00' },
  '1': { enabled: true, open: '09:00', close: '19:00' },
  '2': { enabled: true, open: '09:00', close: '19:00' },
  '3': { enabled: true, open: '09:00', close: '19:00' },
  '4': { enabled: true, open: '09:00', close: '19:00' },
  '5': { enabled: true, open: '09:00', close: '19:00' },
  '6': { enabled: true, open: '09:00', close: '19:00' },
};

const DEFAULT_SCHEDULE_SETTINGS: ScheduleSettings = {
  max_booking_days: 60,
  max_simultaneous_appointments: MAX_SIMULTANEOUS_APPOINTMENTS,
  slot_interval_minutes: 30,
  weekly_schedule: DEFAULT_WEEKLY_SCHEDULE,
};

const BLOCK_TYPES: ScheduleBlockType[] = ['closed', 'vacation', 'special_hours'];

// =========================================================================
// FUNCIONES AUXILIARES
// =========================================================================

const padNumber = (value: number) => String(value).padStart(2, '0');

const normalizeStatus = (status: string) => {
  if (status === 'cancelled') return 'canceled';
  return status;
};

const parseDateWithoutTimezone = (dateText: string): Date => {
  return new Date(dateText);
};

const addMinutes = (date: Date, minutes: number): Date => {
  return new Date(date.getTime() + minutes * 60000);
};

const formatDateForPostgres = (date: Date): string => {
  const year = date.getFullYear();
  const month = padNumber(date.getMonth() + 1);
  const day = padNumber(date.getDate());
  const hour = padNumber(date.getHours());
  const minute = padNumber(date.getMinutes());
  const second = padNumber(date.getSeconds());

  return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
};

const formatDateKey = (date: Date): string => {
  return `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(date.getDate())}`;
};

const parseMonthParam = (monthParam?: string) => {
  const today = new Date();

  if (!monthParam) {
    return {
      year: today.getFullYear(),
      monthIndex: today.getMonth(),
    };
  }

  const match = /^(\d{4})-(\d{2})$/.exec(monthParam);

  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);

  if (month < 1 || month > 12) {
    return null;
  }

  return {
    year,
    monthIndex: month - 1,
  };
};

const buildDateWithTime = (dateText: string, timeText: string): Date => {
  return new Date(`${dateText}T${timeText}:00`);
};

const formatAppointmentDateLong = (value: string | Date) =>
  new Intl.DateTimeFormat('es-MX', {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'America/Mexico_City',
  }).format(new Date(value));

const formatAppointmentTime = (value: string | Date) =>
  new Intl.DateTimeFormat('es-MX', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'America/Mexico_City',
  }).format(new Date(value));

const formatMoney = (value: number) =>
  new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
  }).format(value || 0);

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

const getSiteSettingValue = async (key: string, fallback: string) => {
  try {
    const result = await pool.query(
      'SELECT setting_value FROM public.site_settings WHERE setting_key = $1 LIMIT 1',
      [key]
    );

    return result.rows[0]?.setting_value || fallback;
  } catch (error) {
    return fallback;
  }
};

type AppointmentConfirmationEmail = {
  appointmentId: number;
  clientName: string;
  clientEmail: string;
  serviceName: string;
  appointmentDate: string | Date;
  durationMinutes: number;
  totalAmount: number;
  depositAmount: number;
};

const sendAppointmentConfirmationEmail = async ({
  appointmentId,
  clientName,
  clientEmail,
  serviceName,
  appointmentDate,
  durationMinutes,
  totalAmount,
  depositAmount,
}: AppointmentConfirmationEmail) => {
  if (!clientEmail) return;

  const businessAddress = await getSiteSettingValue(
    'business_address',
    'Velazquez Ibarra 22, Centro, Huejutla, Hgo. C.P. 43011'
  );
  const phonePrimary = await getSiteSettingValue('phone_primary', '771 202 8110');
  const formattedDate = formatAppointmentDateLong(appointmentDate);
  const formattedTime = formatAppointmentTime(appointmentDate);
  const pendingAmount = Math.max(0, Number(totalAmount || 0) - Number(depositAmount || 0));
  const safeClientName = escapeHtml(clientName || 'cliente');
  const safeServiceName = escapeHtml(serviceName);
  const safeBusinessAddress = escapeHtml(businessAddress);
  const safePhonePrimary = escapeHtml(phonePrimary);

  await sendMail({
    to: clientEmail,
    subject: 'Tu cita ha sido confirmada',
    text:
      `Hola ${clientName || 'cliente'}, tu cita ha sido confirmada.\n\n` +
      `Servicio: ${serviceName}\n` +
      `Fecha: ${formattedDate}\n` +
      `Hora: ${formattedTime}\n` +
      `Duracion: ${durationMinutes} minutos\n` +
      `Total: ${formatMoney(totalAmount)}\n` +
      `Anticipo: ${formatMoney(depositAmount)}\n` +
      `Pendiente: ${formatMoney(pendingAmount)}\n` +
      `Direccion: ${businessAddress}\n` +
      `Telefono: ${phonePrimary}\n\n` +
      'Te esperamos. Si necesitas cancelar o reagendar, hazlo con al menos 24 horas de anticipacion.',
    html: `
      <div style="font-family:Arial,sans-serif;background:#faf6f0;padding:24px;color:#2e1a0e">
        <div style="max-width:560px;margin:auto;background:#fff;border:1px solid #eadbc6;border-radius:18px;overflow:hidden">
          <div style="background:#2b160c;color:#fff;padding:24px">
            <p style="margin:0 0 8px;color:#d5a94f;letter-spacing:3px;font-size:12px;font-weight:700">CITA CONFIRMADA</p>
            <h1 style="margin:0;font-size:26px">Ezequiel Castillo Hair Designer</h1>
          </div>
          <div style="padding:26px">
            <p style="font-size:17px;margin:0 0 18px">Hola <strong>${safeClientName}</strong>, tu cita quedó confirmada.</p>
            <div style="background:#fff8ee;border:1px solid #eadbc6;border-radius:14px;padding:18px;margin-bottom:18px">
              <p style="margin:0 0 10px"><strong>Servicio:</strong> ${safeServiceName}</p>
              <p style="margin:0 0 10px"><strong>Fecha:</strong> ${formattedDate}</p>
              <p style="margin:0 0 10px"><strong>Hora:</strong> ${formattedTime}</p>
              <p style="margin:0"><strong>Duracion:</strong> ${durationMinutes} minutos</p>
            </div>
            <table style="width:100%;border-collapse:collapse;margin-bottom:18px">
              <tr>
                <td style="padding:10px;border-bottom:1px solid #eadbc6;color:#7a6657">Total</td>
                <td style="padding:10px;border-bottom:1px solid #eadbc6;text-align:right;font-weight:700">${formatMoney(totalAmount)}</td>
              </tr>
              <tr>
                <td style="padding:10px;border-bottom:1px solid #eadbc6;color:#7a6657">Anticipo</td>
                <td style="padding:10px;border-bottom:1px solid #eadbc6;text-align:right;font-weight:700">${formatMoney(depositAmount)}</td>
              </tr>
              <tr>
                <td style="padding:10px;color:#7a6657">Pendiente</td>
                <td style="padding:10px;text-align:right;font-weight:700">${formatMoney(pendingAmount)}</td>
              </tr>
            </table>
            <p style="margin:0 0 8px"><strong>Direccion:</strong> ${safeBusinessAddress}</p>
            <p style="margin:0 0 18px"><strong>Telefono:</strong> ${safePhonePrimary}</p>
            <p style="margin:0;color:#7a6657;font-size:14px">Si necesitas cancelar o reagendar, hazlo con al menos 24 horas de anticipacion.</p>
            <p style="margin:18px 0 0;color:#9b8068;font-size:12px">Folio de cita: #${appointmentId}</p>
          </div>
        </div>
      </div>
    `,
  });
};

const isValidTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

const timeToMinutes = (value: string) => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};

const isValidDateKey = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

const normalizeWeeklySchedule = (rawSchedule: any): WeeklySchedule => {
  const schedule: WeeklySchedule = {};

  for (let day = 0; day <= 6; day += 1) {
    const key = String(day);
    const fallback = DEFAULT_WEEKLY_SCHEDULE[key];
    const rawDay = rawSchedule?.[key] || {};
    const open = isValidTime(String(rawDay.open || '')) ? String(rawDay.open) : fallback.open;
    const close = isValidTime(String(rawDay.close || '')) ? String(rawDay.close) : fallback.close;

    schedule[key] = {
      enabled: Boolean(rawDay.enabled ?? fallback.enabled),
      open,
      close: timeToMinutes(close) > timeToMinutes(open) ? close : fallback.close,
    };
  }

  return schedule;
};

const ensureScheduleTables = async (db: Pool | PoolClient = pool) => {
  await db.query(`
    CREATE SCHEMA IF NOT EXISTS operations;

    CREATE TABLE IF NOT EXISTS operations.appointment_schedule_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      max_booking_days INTEGER NOT NULL DEFAULT 60,
      max_simultaneous_appointments INTEGER NOT NULL DEFAULT 2,
      slot_interval_minutes INTEGER NOT NULL DEFAULT 30,
      weekly_schedule JSONB NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT appointment_schedule_settings_single_row CHECK (id = 1)
    );

    CREATE TABLE IF NOT EXISTS operations.appointment_schedule_blocks (
      id SERIAL PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('closed', 'vacation', 'special_hours')),
      label TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      is_full_day BOOLEAN NOT NULL DEFAULT TRUE,
      open_time TEXT,
      close_time TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT appointment_schedule_blocks_date_range CHECK (end_date >= start_date)
    );

    CREATE INDEX IF NOT EXISTS idx_appointment_schedule_blocks_range
      ON operations.appointment_schedule_blocks(start_date, end_date);
  `);

  await db.query(
    `
      INSERT INTO operations.appointment_schedule_settings (
        id,
        max_booking_days,
        max_simultaneous_appointments,
        slot_interval_minutes,
        weekly_schedule
      )
      VALUES (1, $1, $2, $3, $4::jsonb)
      ON CONFLICT (id) DO NOTHING;
    `,
    [
      DEFAULT_SCHEDULE_SETTINGS.max_booking_days,
      DEFAULT_SCHEDULE_SETTINGS.max_simultaneous_appointments,
      DEFAULT_SCHEDULE_SETTINGS.slot_interval_minutes,
      JSON.stringify(DEFAULT_SCHEDULE_SETTINGS.weekly_schedule),
    ]
  );
};

const getScheduleSettings = async (db: Pool | PoolClient = pool): Promise<ScheduleSettings> => {
  await ensureScheduleTables(db);

  const result = await db.query(
    `
      SELECT
        max_booking_days,
        max_simultaneous_appointments,
        slot_interval_minutes,
        weekly_schedule
      FROM operations.appointment_schedule_settings
      WHERE id = 1;
    `
  );

  const row = result.rows[0] || DEFAULT_SCHEDULE_SETTINGS;

  return {
    max_booking_days: Math.max(1, Number(row.max_booking_days || DEFAULT_SCHEDULE_SETTINGS.max_booking_days)),
    max_simultaneous_appointments: Math.max(
      1,
      Number(row.max_simultaneous_appointments || DEFAULT_SCHEDULE_SETTINGS.max_simultaneous_appointments)
    ),
    slot_interval_minutes: Math.max(15, Number(row.slot_interval_minutes || DEFAULT_SCHEDULE_SETTINGS.slot_interval_minutes)),
    weekly_schedule: normalizeWeeklySchedule(row.weekly_schedule),
  };
};

const getScheduleBlocksForDate = async (
  dateKey: string,
  db: Pool | PoolClient = pool
): Promise<ScheduleBlock[]> => {
  await ensureScheduleTables(db);

  const result = await db.query(
    `
      SELECT
        id,
        type,
        label,
        TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
        TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
        is_full_day,
        open_time,
        close_time,
        is_active
      FROM operations.appointment_schedule_blocks
      WHERE is_active = TRUE
      AND $1::date BETWEEN start_date AND end_date
      ORDER BY
        CASE
          WHEN type IN ('closed', 'vacation') THEN 1
          WHEN type = 'special_hours' THEN 2
          ELSE 3
        END,
        id DESC;
    `,
    [dateKey]
  );

  return result.rows;
};

const getScheduleBlocksForRange = async (
  startDate: Date,
  endDate: Date,
  db: Pool | PoolClient = pool
): Promise<ScheduleBlock[]> => {
  await ensureScheduleTables(db);

  const result = await db.query(
    `
      SELECT
        id,
        type,
        label,
        TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
        TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
        is_full_day,
        open_time,
        close_time,
        is_active
      FROM operations.appointment_schedule_blocks
      WHERE is_active = TRUE
      AND start_date <= $2::date
      AND end_date >= $1::date
      ORDER BY
        CASE
          WHEN type IN ('closed', 'vacation') THEN 1
          WHEN type = 'special_hours' THEN 2
          ELSE 3
        END,
        id DESC;
    `,
    [
      formatDateKey(startDate),
      formatDateKey(endDate),
    ]
  );

  return result.rows;
};

const buildScheduleForDate = (
  date: Date,
  settings: ScheduleSettings,
  blocks: ScheduleBlock[]
): DaySchedule => {
  const closedBlock = blocks.find((block) => block.type === 'closed' || block.type === 'vacation');

  if (closedBlock) {
    return {
      isOpen: false,
      reason: closedBlock.label || 'Dia bloqueado',
      source: closedBlock.type,
      settings,
      block: closedBlock,
    };
  }

  const specialHours = blocks.find(
    (block) =>
      block.type === 'special_hours' &&
      block.open_time &&
      block.close_time &&
      isValidTime(block.open_time) &&
      isValidTime(block.close_time) &&
      timeToMinutes(block.close_time) > timeToMinutes(block.open_time)
  );

  if (specialHours && specialHours.open_time && specialHours.close_time) {
    return {
      isOpen: true,
      open: specialHours.open_time,
      close: specialHours.close_time,
      reason: specialHours.label || 'Horario especial',
      source: 'special_hours',
      settings,
      block: specialHours,
    };
  }

  const dayConfig = settings.weekly_schedule[String(date.getDay())];

  if (!dayConfig?.enabled) {
    return {
      isOpen: false,
      reason: 'Dia no habilitado para citas',
      source: 'weekly',
      settings,
    };
  }

  return {
    isOpen: true,
    open: dayConfig.open,
    close: dayConfig.close,
    reason: 'Horario regular',
    source: 'weekly',
    settings,
  };
};

const getScheduleForDate = async (
  date: Date,
  settings?: ScheduleSettings,
  db: Pool | PoolClient = pool
): Promise<DaySchedule> => {
  const activeSettings = settings || await getScheduleSettings(db);
  const dateKey = formatDateKey(date);
  const blocks = await getScheduleBlocksForDate(dateKey, db);
  return buildScheduleForDate(date, activeSettings, blocks);
};

const getMaxBookingDateKey = (settings: ScheduleSettings) => {
  const maxDate = new Date();
  maxDate.setHours(23, 59, 59, 999);
  maxDate.setDate(maxDate.getDate() + Number(settings.max_booking_days || 60));
  return formatDateKey(maxDate);
};

type BusyInterval = {
  start: Date;
  end: Date;
};

const ensureAppointmentReviewsTable = async (db: Pool | PoolClient = pool) => {
  await db.query(`
    CREATE SCHEMA IF NOT EXISTS operations;

    CREATE TABLE IF NOT EXISTS operations.appointment_reviews (
      id SERIAL PRIMARY KEY,
      appointment_id INTEGER NOT NULL UNIQUE REFERENCES operations.appointments(id) ON DELETE CASCADE,
      client_id INTEGER NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_appointment_reviews_client_id
      ON operations.appointment_reviews(client_id);
  `);
};

const getBusyIntervals = async (rangeStart: Date, rangeEnd: Date): Promise<BusyInterval[]> => {
  const result = await pool.query(
    `
    SELECT
      a.appointment_date,
      (a.appointment_date + (s.duration_minutes || ' minutes')::interval) AS appointment_end
    FROM operations.appointments a
    JOIN operations.services s ON s.id = a.service_id
    WHERE a.status IN ('pending', 'confirmed')
    AND a.appointment_date < $2::timestamp
    AND (a.appointment_date + (s.duration_minutes || ' minutes')::interval) > $1::timestamp;
    `,
    [
      formatDateForPostgres(rangeStart),
      formatDateForPostgres(rangeEnd),
    ]
  );

  return result.rows.map((row) => ({
    start: new Date(row.appointment_date),
    end: new Date(row.appointment_end),
  }));
};

const countOverlappingIntervals = (
  busyIntervals: BusyInterval[],
  startDate: Date,
  endDate: Date
) => {
  return busyIntervals.filter((interval) => interval.start < endDate && interval.end > startDate).length;
};

const getCalendarStatusSQL = `
  CASE
    WHEN a.status = 'canceled' THEN 'canceled'
    WHEN a.status = 'no_show' THEN 'no_show'
    WHEN a.status = 'completed' THEN 'completed'

    WHEN NOW() < a.appointment_date THEN a.status

    WHEN NOW() >= a.appointment_date
      AND NOW() < (a.appointment_date + (s.duration_minutes || ' minutes')::interval)
      AND a.status = 'confirmed'
      THEN 'in_process'

    WHEN NOW() >= (a.appointment_date + (s.duration_minutes || ' minutes')::interval)
      AND a.status IN ('pending', 'confirmed')
      THEN 'pending_review'

    ELSE a.status
  END AS calendar_status
`;

const getCalendarStatusLabelSQL = `
  CASE
    WHEN a.status = 'canceled' THEN 'Cancelada'
    WHEN a.status = 'no_show' THEN 'No asistió'
    WHEN a.status = 'completed' THEN 'Finalizada'

    WHEN NOW() < a.appointment_date AND a.status = 'confirmed' THEN 'Confirmada'
    WHEN NOW() < a.appointment_date AND a.status = 'pending' THEN 'Pendiente'

    WHEN NOW() >= a.appointment_date
      AND NOW() < (a.appointment_date + (s.duration_minutes || ' minutes')::interval)
      AND a.status = 'confirmed'
      THEN 'En proceso'

    WHEN NOW() >= (a.appointment_date + (s.duration_minutes || ' minutes')::interval)
      AND a.status IN ('pending', 'confirmed')
      THEN 'Pendiente de cierre'

    ELSE a.status
  END AS calendar_status_label
`;

const getScheduleBlocks = async () => {
  await ensureScheduleTables();

  const result = await pool.query(
    `
      SELECT
        id,
        type,
        label,
        TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
        TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
        is_full_day,
        open_time,
        close_time,
        is_active,
        created_at,
        updated_at
      FROM operations.appointment_schedule_blocks
      WHERE is_active = TRUE
      ORDER BY start_date ASC, id DESC;
    `
  );

  return result.rows;
};

// =========================================================================
// CONFIGURACION AVANZADA DE AGENDA
// =========================================================================

export const getAppointmentScheduleSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const settings = await getScheduleSettings();
    const blocks = await getScheduleBlocks();

    res.json({
      settings,
      blocks,
    });
  } catch (error) {
    console.error('Error al obtener configuracion de agenda:', error);
    res.status(500).json({ message: 'Error interno al obtener configuracion de agenda' });
  }
};

export const updateAppointmentScheduleSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    await ensureScheduleTables();

    const maxBookingDays = Math.floor(Number(req.body?.max_booking_days || DEFAULT_SCHEDULE_SETTINGS.max_booking_days));
    const maxSimultaneous = Math.floor(Number(req.body?.max_simultaneous_appointments || DEFAULT_SCHEDULE_SETTINGS.max_simultaneous_appointments));
    const slotInterval = Math.floor(Number(req.body?.slot_interval_minutes || DEFAULT_SCHEDULE_SETTINGS.slot_interval_minutes));
    const weeklySchedule = normalizeWeeklySchedule(req.body?.weekly_schedule);

    if (maxBookingDays < 1 || maxBookingDays > 365) {
      res.status(400).json({ message: 'El rango maximo debe estar entre 1 y 365 dias' });
      return;
    }

    if (maxSimultaneous < 1 || maxSimultaneous > 10) {
      res.status(400).json({ message: 'La capacidad simultanea debe estar entre 1 y 10 citas' });
      return;
    }

    if (![15, 30, 45, 60].includes(slotInterval)) {
      res.status(400).json({ message: 'El intervalo debe ser 15, 30, 45 o 60 minutos' });
      return;
    }

    for (const dayConfig of Object.values(weeklySchedule)) {
      if (dayConfig.enabled && timeToMinutes(dayConfig.close) <= timeToMinutes(dayConfig.open)) {
        res.status(400).json({ message: 'Cada dia habilitado debe cerrar despues de abrir' });
        return;
      }
    }

    const result = await pool.query(
      `
        UPDATE operations.appointment_schedule_settings
        SET max_booking_days = $1,
            max_simultaneous_appointments = $2,
            slot_interval_minutes = $3,
            weekly_schedule = $4::jsonb,
            updated_at = NOW()
        WHERE id = 1
        RETURNING max_booking_days, max_simultaneous_appointments, slot_interval_minutes, weekly_schedule;
      `,
      [
        maxBookingDays,
        maxSimultaneous,
        slotInterval,
        JSON.stringify(weeklySchedule),
      ]
    );

    res.json({
      message: 'Configuracion de agenda actualizada',
      settings: {
        ...result.rows[0],
        weekly_schedule: normalizeWeeklySchedule(result.rows[0].weekly_schedule),
      },
    });
  } catch (error) {
    console.error('Error al actualizar configuracion de agenda:', error);
    res.status(500).json({ message: 'Error interno al actualizar configuracion de agenda' });
  }
};

export const createScheduleBlock = async (req: Request, res: Response): Promise<void> => {
  try {
    await ensureScheduleTables();

    const type = String(req.body?.type || '').trim() as ScheduleBlockType;
    const startDate = String(req.body?.start_date || '').trim();
    const endDate = String(req.body?.end_date || startDate).trim();
    const label = String(req.body?.label || '').trim() || (
      type === 'special_hours' ? 'Horario especial' : type === 'vacation' ? 'Vacaciones' : 'Dia bloqueado'
    );
    const openTime = req.body?.open_time ? String(req.body.open_time).trim() : null;
    const closeTime = req.body?.close_time ? String(req.body.close_time).trim() : null;
    const isFullDay = type === 'special_hours' ? false : true;

    if (!BLOCK_TYPES.includes(type)) {
      res.status(400).json({ message: 'Tipo de bloqueo invalido' });
      return;
    }

    if (!isValidDateKey(startDate) || !isValidDateKey(endDate) || endDate < startDate) {
      res.status(400).json({ message: 'Rango de fechas invalido' });
      return;
    }

    if (type === 'special_hours') {
      if (!openTime || !closeTime || !isValidTime(openTime) || !isValidTime(closeTime) || timeToMinutes(closeTime) <= timeToMinutes(openTime)) {
        res.status(400).json({ message: 'El horario especial debe tener apertura y cierre validos' });
        return;
      }
    }

    const result = await pool.query(
      `
        INSERT INTO operations.appointment_schedule_blocks (
          type,
          label,
          start_date,
          end_date,
          is_full_day,
          open_time,
          close_time
        )
        VALUES ($1, $2, $3::date, $4::date, $5, $6, $7)
        RETURNING
          id,
          type,
          label,
          TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
          TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
          is_full_day,
          open_time,
          close_time,
          is_active;
      `,
      [
        type,
        label,
        startDate,
        endDate,
        isFullDay,
        type === 'special_hours' ? openTime : null,
        type === 'special_hours' ? closeTime : null,
      ]
    );

    res.status(201).json({
      message: 'Bloqueo de agenda guardado',
      block: result.rows[0],
    });
  } catch (error) {
    console.error('Error al crear bloqueo de agenda:', error);
    res.status(500).json({ message: 'Error interno al crear bloqueo de agenda' });
  }
};

export const updateScheduleBlock = async (req: Request, res: Response): Promise<void> => {
  const blockId = Number(req.params.id);

  if (!Number.isInteger(blockId)) {
    res.status(400).json({ message: 'Bloqueo invalido' });
    return;
  }

  try {
    await ensureScheduleTables();

    const type = String(req.body?.type || '').trim() as ScheduleBlockType;
    const startDate = String(req.body?.start_date || '').trim();
    const endDate = String(req.body?.end_date || startDate).trim();
    const label = String(req.body?.label || '').trim();
    const openTime = req.body?.open_time ? String(req.body.open_time).trim() : null;
    const closeTime = req.body?.close_time ? String(req.body.close_time).trim() : null;

    if (!BLOCK_TYPES.includes(type)) {
      res.status(400).json({ message: 'Tipo de bloqueo invalido' });
      return;
    }

    if (!label || !isValidDateKey(startDate) || !isValidDateKey(endDate) || endDate < startDate) {
      res.status(400).json({ message: 'Datos de bloqueo invalidos' });
      return;
    }

    if (type === 'special_hours') {
      if (!openTime || !closeTime || !isValidTime(openTime) || !isValidTime(closeTime) || timeToMinutes(closeTime) <= timeToMinutes(openTime)) {
        res.status(400).json({ message: 'El horario especial debe tener apertura y cierre validos' });
        return;
      }
    }

    const result = await pool.query(
      `
        UPDATE operations.appointment_schedule_blocks
        SET type = $1,
            label = $2,
            start_date = $3::date,
            end_date = $4::date,
            is_full_day = $5,
            open_time = $6,
            close_time = $7,
            updated_at = NOW()
        WHERE id = $8
        AND is_active = TRUE
        RETURNING
          id,
          type,
          label,
          TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
          TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
          is_full_day,
          open_time,
          close_time,
          is_active;
      `,
      [
        type,
        label,
        startDate,
        endDate,
        type === 'special_hours' ? false : true,
        type === 'special_hours' ? openTime : null,
        type === 'special_hours' ? closeTime : null,
        blockId,
      ]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ message: 'Bloqueo no encontrado' });
      return;
    }

    res.json({
      message: 'Bloqueo actualizado',
      block: result.rows[0],
    });
  } catch (error) {
    console.error('Error al actualizar bloqueo de agenda:', error);
    res.status(500).json({ message: 'Error interno al actualizar bloqueo de agenda' });
  }
};

export const deleteScheduleBlock = async (req: Request, res: Response): Promise<void> => {
  const blockId = Number(req.params.id);

  if (!Number.isInteger(blockId)) {
    res.status(400).json({ message: 'Bloqueo invalido' });
    return;
  }

  try {
    const result = await pool.query(
      `
        UPDATE operations.appointment_schedule_blocks
        SET is_active = FALSE,
            updated_at = NOW()
        WHERE id = $1
        AND is_active = TRUE
        RETURNING id;
      `,
      [blockId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ message: 'Bloqueo no encontrado' });
      return;
    }

    res.json({ message: 'Bloqueo eliminado' });
  } catch (error) {
    console.error('Error al eliminar bloqueo de agenda:', error);
    res.status(500).json({ message: 'Error interno al eliminar bloqueo de agenda' });
  }
};

// =========================================================================
// VALIDAR DISPONIBILIDAD
// =========================================================================

const checkAvailability = async (
  appointmentDate: string,
  serviceId: number,
  excludeAppointmentId?: number
) => {
  const serviceQuery = `
    SELECT id, name, price, duration_minutes, is_active
    FROM operations.services
    WHERE id = $1;
  `;

  const serviceResult = await pool.query(serviceQuery, [serviceId]);

  if (serviceResult.rows.length === 0) {
    return {
      available: false,
      reason: 'Servicio no encontrado',
      service: null,
      conflicts: 0,
    };
  }

  const service = serviceResult.rows[0];

  if (service.is_active === false) {
    return {
      available: false,
      reason: 'El servicio no está activo',
      service,
      conflicts: 0,
    };
  }

  const startDate = parseDateWithoutTimezone(appointmentDate);
  const endDate = addMinutes(startDate, Number(service.duration_minutes));
  const now = new Date();
  const settings = await getScheduleSettings();
  const maxBookingDateKey = getMaxBookingDateKey(settings);
  const dateOnly = appointmentDate.split('T')[0] || appointmentDate.split(' ')[0];

  if (Number.isNaN(startDate.getTime())) {
    return {
      available: false,
      reason: 'Fecha de cita invalida',
      service,
      conflicts: 0,
    };
  }

  if (startDate <= now) {
    return {
      available: false,
      reason: 'No puedes agendar en un horario pasado',
      service,
      conflicts: 0,
    };
  }

  if (dateOnly > maxBookingDateKey) {
    return {
      available: false,
      reason: `Solo se puede agendar dentro de los proximos ${settings.max_booking_days} dias`,
      service,
      conflicts: 0,
    };
  }

  const daySchedule = await getScheduleForDate(startDate, settings);

  if (!daySchedule.isOpen || !daySchedule.open || !daySchedule.close) {
    return {
      available: false,
      reason: daySchedule.reason,
      service,
      conflicts: 0,
    };
  }

  const openDate = buildDateWithTime(dateOnly, daySchedule.open);
  const closeDate = buildDateWithTime(dateOnly, daySchedule.close);

  if (startDate < openDate || endDate > closeDate) {
    return {
      available: false,
      reason: `El horario esta fuera del horario laboral (${daySchedule.open} a ${daySchedule.close})`,
      service,
      conflicts: 0,
    };
  }

  let conflictQuery = `
    SELECT COUNT(*)::int AS total
    FROM operations.appointments a
    JOIN operations.services s ON s.id = a.service_id
    WHERE a.status IN ('pending', 'confirmed')
    AND a.appointment_date < $2::timestamp
    AND (a.appointment_date + (s.duration_minutes || ' minutes')::interval) > $1::timestamp
  `;

  const params: any[] = [
    formatDateForPostgres(startDate),
    formatDateForPostgres(endDate),
  ];

  if (excludeAppointmentId) {
    conflictQuery += ` AND a.id <> $3`;
    params.push(excludeAppointmentId);
  }

  const conflictResult = await pool.query(conflictQuery, params);
  const conflicts = Number(conflictResult.rows[0].total);
  const capacity = Number(settings.max_simultaneous_appointments || MAX_SIMULTANEOUS_APPOINTMENTS);

  return {
    available: conflicts < capacity,
    reason:
      conflicts < capacity
        ? 'Horario disponible'
        : `Horario no disponible, ya hay ${capacity} cita(s) en ese rango`,
    service,
    conflicts,
  };
};

// =========================================================================
// 1. OBTENER CITAS PARA EL PANEL/CALENDARIO
// =========================================================================

export const getAppointments = async (req: Request, res: Response): Promise<void> => {
  try {
    const { date_from, date_to, status, origin } = req.query;

    const conditions: string[] = [];
    const params: any[] = [];

    if (date_from) {
      params.push(date_from);
      conditions.push(`a.appointment_date >= $${params.length}::timestamp`);
    }

    if (date_to) {
      params.push(date_to);
      conditions.push(`a.appointment_date <= $${params.length}::timestamp`);
    }

    if (status) {
      params.push(status);
      conditions.push(`a.status = $${params.length}`);
    }

    if (origin) {
      params.push(origin);
      conditions.push(`a.appointment_origin = $${params.length}`);
    }

    const whereSQL = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const query = `
      SELECT 
        a.id,
        a.client_id,
        u.full_name AS cliente,
        u.email AS cliente_email,
        u.phone AS cliente_telefono,

        a.service_id,
        s.name AS servicio,
        s.duration_minutes,
        s.price AS service_price,

        a.appointment_date,
        (a.appointment_date + (s.duration_minutes || ' minutes')::interval) AS appointment_end,

        a.status,
        ${getCalendarStatusSQL},
        ${getCalendarStatusLabelSQL},

        a.total_amount,
        a.deposit_amount,
        (a.total_amount - a.deposit_amount) AS remaining_amount,

        COALESCE(a.appointment_origin, 'web') AS appointment_origin,

        a.created_at,
        a.updated_at
      FROM operations.appointments a
      LEFT JOIN auth.users u ON a.client_id = u.id
      LEFT JOIN operations.services s ON a.service_id = s.id
      ${whereSQL}
      ORDER BY a.appointment_date ASC;
    `;

    const result = await pool.query(query, params);

    res.json({
      total: result.rows.length,
      appointments: result.rows,
    });
  } catch (error) {
    console.error('🔥 Error al obtener las citas:', error);
    res.status(500).json({
      message: 'Error interno del servidor al cargar las citas',
    });
  }
};

// =========================================================================
// 2. OBTENER CITAS DEL CLIENTE AUTENTICADO
// =========================================================================

export const getMyAppointments = async (req: Request, res: Response): Promise<void> => {
  try {
    const clientId = (req as any).user?.id;

    if (!clientId) {
      res.status(401).json({
        message: 'No se pudo identificar al cliente desde el token',
      });
      return;
    }

    await ensureAppointmentReviewsTable();

    const query = `
      SELECT
        a.id,
        a.client_id,
        u.full_name AS cliente,
        u.email AS cliente_email,
        u.phone AS cliente_telefono,

        a.service_id,
        s.name AS servicio,
        s.duration_minutes,
        s.price AS service_price,

        a.appointment_date,
        (a.appointment_date + (s.duration_minutes || ' minutes')::interval) AS appointment_end,

        a.status,
        ${getCalendarStatusSQL},
        ${getCalendarStatusLabelSQL},

        a.total_amount,
        a.deposit_amount,
        (a.total_amount - a.deposit_amount) AS remaining_amount,

        COALESCE(a.appointment_origin, 'web') AS appointment_origin,

        ar.rating AS review_rating,
        ar.comment AS review_comment,
        ar.created_at AS review_created_at,

        a.created_at,
        a.updated_at
      FROM operations.appointments a
      LEFT JOIN auth.users u ON a.client_id = u.id
      LEFT JOIN operations.services s ON a.service_id = s.id
      LEFT JOIN operations.appointment_reviews ar ON ar.appointment_id = a.id
      WHERE a.client_id = $1
      ORDER BY a.appointment_date DESC;
    `;

    const result = await pool.query(query, [clientId]);

    res.json({
      total: result.rows.length,
      appointments: result.rows,
    });
  } catch (error) {
    console.error('🔥 Error al obtener citas del cliente:', error);
    res.status(500).json({
      message: 'Error interno del servidor al cargar tus citas',
    });
  }
};

// =========================================================================
// 3. CANCELAR CITA DEL CLIENTE AUTENTICADO
// =========================================================================

export const cancelMyAppointment = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  try {
    const clientId = (req as any).user?.id;

    if (!clientId) {
      res.status(401).json({
        message: 'No se pudo identificar al cliente desde el token',
      });
      return;
    }

    const currentResult = await pool.query(
      `
      SELECT
        a.*,
        s.name AS servicio,
        s.duration_minutes
      FROM operations.appointments a
      LEFT JOIN operations.services s ON s.id = a.service_id
      WHERE a.id = $1 AND a.client_id = $2;
      `,
      [id, clientId]
    );

    if (currentResult.rows.length === 0) {
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    const appointment = currentResult.rows[0];

    if (!['pending', 'confirmed'].includes(appointment.status)) {
      res.status(409).json({
        message: 'Esta cita ya no se puede cancelar desde el portal',
      });
      return;
    }

    const appointmentDate = new Date(appointment.appointment_date);
    const minimumCancelDate = addMinutes(new Date(), MIN_CLIENT_CANCEL_HOURS * 60);

    if (appointmentDate <= minimumCancelDate) {
      res.status(409).json({
        message: `Solo puedes cancelar una cita con al menos ${MIN_CLIENT_CANCEL_HOURS} horas de anticipacion`,
      });
      return;
    }

    const result = await pool.query(
      `
      UPDATE operations.appointments
      SET status = 'canceled'
      WHERE id = $1 AND client_id = $2
      RETURNING *;
      `,
      [id, clientId]
    );

    res.json({
      message: 'Cita cancelada correctamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error al cancelar cita del cliente:', error);
    res.status(500).json({
      message: 'Error interno al cancelar la cita',
    });
  }
};

// =========================================================================
// 4. REAGENDAR CITA DEL CLIENTE AUTENTICADO
// =========================================================================

export const rescheduleMyAppointment = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { appointment_date } = req.body;

  try {
    const clientId = (req as any).user?.id;

    if (!clientId) {
      res.status(401).json({
        message: 'No se pudo identificar al cliente desde el token',
      });
      return;
    }

    if (!appointment_date) {
      res.status(400).json({
        message: 'Selecciona la nueva fecha y hora de la cita',
      });
      return;
    }

    const currentResult = await pool.query(
      `
      SELECT
        a.*,
        s.name AS servicio,
        s.duration_minutes
      FROM operations.appointments a
      LEFT JOIN operations.services s ON s.id = a.service_id
      WHERE a.id = $1 AND a.client_id = $2;
      `,
      [id, clientId]
    );

    if (currentResult.rows.length === 0) {
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    const appointment = currentResult.rows[0];

    if (!['pending', 'confirmed'].includes(appointment.status)) {
      res.status(409).json({
        message: 'Esta cita ya no se puede reagendar desde el portal',
      });
      return;
    }

    const originalAppointmentDate = new Date(appointment.appointment_date);
    const minimumRescheduleDate = addMinutes(new Date(), MIN_CLIENT_CANCEL_HOURS * 60);

    if (originalAppointmentDate <= minimumRescheduleDate) {
      res.status(409).json({
        message: `Solo puedes reagendar una cita con al menos ${MIN_CLIENT_CANCEL_HOURS} horas de anticipacion`,
      });
      return;
    }

    const availability = await checkAvailability(
      String(appointment_date),
      Number(appointment.service_id),
      Number(id)
    );

    if (!availability.available) {
      res.status(409).json({
        message: availability.reason,
        availability,
      });
      return;
    }

    const result = await pool.query(
      `
      UPDATE operations.appointments
      SET
        appointment_date = $1,
        total_amount = $2,
        status = 'confirmed',
        updated_at = NOW()
      WHERE id = $3 AND client_id = $4
      RETURNING *;
      `,
      [
        appointment_date,
        Number(availability.service.price),
        id,
        clientId,
      ]
    );

    res.json({
      message: 'Cita reagendada correctamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('Error al reagendar cita del cliente:', error);
    res.status(500).json({
      message: 'Error interno al reagendar la cita',
    });
  }
};

// =========================================================================
// 5. GUARDAR RESEÑA DE UNA CITA COMPLETADA
// =========================================================================

export const upsertMyAppointmentReview = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const rating = Number(req.body?.rating);
  const comment = String(req.body?.comment || '').trim();

  try {
    const clientId = (req as any).user?.id;

    if (!clientId) {
      res.status(401).json({
        message: 'No se pudo identificar al cliente desde el token',
      });
      return;
    }

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      res.status(400).json({
        message: 'Selecciona una calificacion de 1 a 5 estrellas',
      });
      return;
    }

    if (comment.length > 500) {
      res.status(400).json({
        message: 'El comentario no debe superar 500 caracteres',
      });
      return;
    }

    await ensureAppointmentReviewsTable();

    const appointmentResult = await pool.query(
      `
      SELECT id, client_id, status
      FROM operations.appointments
      WHERE id = $1 AND client_id = $2;
      `,
      [id, clientId]
    );

    const appointment = appointmentResult.rows[0];

    if (!appointment) {
      res.status(404).json({ message: 'Cita no encontrada' });
      return;
    }

    if (appointment.status !== 'completed') {
      res.status(409).json({
        message: 'Solo puedes calificar una cita completada',
      });
      return;
    }

    const reviewResult = await pool.query(
      `
      INSERT INTO operations.appointment_reviews (
        appointment_id,
        client_id,
        rating,
        comment
      )
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (appointment_id)
      DO UPDATE SET
        rating = EXCLUDED.rating,
        comment = EXCLUDED.comment,
        updated_at = NOW()
      RETURNING *;
      `,
      [id, clientId, rating, comment]
    );

    res.json({
      message: 'Gracias por compartir tu opinion.',
      review: reviewResult.rows[0],
    });
  } catch (error) {
    console.error('ðŸ”¥ Error al guardar reseña de cita:', error);
    res.status(500).json({
      message: 'Error interno al guardar la reseña',
    });
  }
};

// =========================================================================
// 5. OBTENER DISPONIBILIDAD MENSUAL PARA CALENDARIO DEL CLIENTE
// =========================================================================

export const getAvailabilityCalendar = async (req: Request, res: Response): Promise<void> => {
  try {
    const { service_id, month } = req.query;

    if (!service_id) {
      res.status(400).json({
        message: 'service_id es obligatorio',
      });
      return;
    }

    const parsedMonth = parseMonthParam(month ? String(month) : undefined);

    if (!parsedMonth) {
      res.status(400).json({
        message: 'El mes debe tener formato YYYY-MM',
      });
      return;
    }

    const serviceResult = await pool.query(
      `
      SELECT id, name, description, price, duration_minutes, is_active
      FROM operations.services
      WHERE id = $1;
      `,
      [Number(service_id)]
    );

    if (serviceResult.rows.length === 0) {
      res.status(404).json({ message: 'Servicio no encontrado' });
      return;
    }

    const service = serviceResult.rows[0];

    if (service.is_active === false) {
      res.status(409).json({ message: 'El servicio no esta activo' });
      return;
    }

    const { year, monthIndex } = parsedMonth;
    const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
    const monthStart = new Date(year, monthIndex, 1, 0, 0, 0);
    const monthLastDay = new Date(year, monthIndex, daysInMonth, 23, 59, 59);
    const monthEnd = new Date(year, monthIndex + 1, 1, 0, 0, 0);
    const settings = await getScheduleSettings();
    const scheduleBlocks = await getScheduleBlocksForRange(monthStart, monthLastDay);
    const busyIntervals = await getBusyIntervals(monthStart, monthEnd);
    const now = new Date();
    const todayKey = formatDateKey(now);
    const maxBookingDateKey = getMaxBookingDateKey(settings);
    const intervalMinutes = Number(settings.slot_interval_minutes || 30);
    const capacity = Number(settings.max_simultaneous_appointments || MAX_SIMULTANEOUS_APPOINTMENTS);

    const days = [];

    for (let day = 1; day <= daysInMonth; day += 1) {
      const date = new Date(year, monthIndex, day, 12, 0, 0);
      const dateKey = formatDateKey(date);
      const dayBlocks = scheduleBlocks.filter(
        (block) => block.start_date <= dateKey && block.end_date >= dateKey
      );
      const daySchedule = buildScheduleForDate(date, settings, dayBlocks);

      if (!daySchedule.isOpen || !daySchedule.open || !daySchedule.close) {
        days.push({
          date: dateKey,
          status: 'closed',
          label: daySchedule.reason || 'Cerrado',
          available_slots: 0,
          total_slots: 0,
        });
        continue;
      }

      if (dateKey < todayKey) {
        days.push({
          date: dateKey,
          status: 'past',
          label: 'Pasado',
          available_slots: 0,
          total_slots: 0,
          business_hours: {
            open: daySchedule.open,
            close: daySchedule.close,
          },
        });
        continue;
      }

      if (dateKey > maxBookingDateKey) {
        days.push({
          date: dateKey,
          status: 'closed',
          label: 'Fuera de rango',
          available_slots: 0,
          total_slots: 0,
          business_hours: {
            open: daySchedule.open,
            close: daySchedule.close,
          },
        });
        continue;
      }

      const openDate = new Date(`${dateKey}T${daySchedule.open}:00`);
      const closeDate = new Date(`${dateKey}T${daySchedule.close}:00`);
      const dayBusyIntervals = busyIntervals.filter(
        (interval) => interval.start < closeDate && interval.end > openDate
      );
      let current = new Date(openDate);
      let totalSlots = 0;
      let availableSlots = 0;

      while (current < closeDate) {
        const startDate = new Date(current);
        const endDate = addMinutes(startDate, Number(service.duration_minutes));

        if (endDate > closeDate) {
          current = addMinutes(current, intervalMinutes);
          continue;
        }

        if (startDate <= now) {
          current = addMinutes(current, intervalMinutes);
          continue;
        }

        totalSlots += 1;

        const conflicts = countOverlappingIntervals(dayBusyIntervals, startDate, endDate);

        if (conflicts < capacity) {
          availableSlots += 1;
        }

        current = addMinutes(current, intervalMinutes);
      }

      let status = 'available';
      let label = 'Disponible';

      if (totalSlots === 0 || availableSlots === 0) {
        status = 'full';
        label = 'Saturado';
      } else if (availableSlots < totalSlots) {
        status = 'limited';
        label = 'Pocos espacios';
      }

      days.push({
        date: dateKey,
        status,
        label,
        available_slots: availableSlots,
        total_slots: totalSlots,
        business_hours: {
          open: daySchedule.open,
          close: daySchedule.close,
        },
      });
    }

    res.json({
      month: `${year}-${padNumber(monthIndex + 1)}`,
      service,
      days,
    });
  } catch (error) {
    console.error('🔥 Error al obtener calendario de disponibilidad:', error);
    res.status(500).json({
      message: 'Error interno al obtener disponibilidad del calendario',
    });
  }
};

// =========================================================================
// 5. CONSULTAR DISPONIBILIDAD DE UN HORARIO
// =========================================================================

export const getAppointmentAvailability = async (req: Request, res: Response): Promise<void> => {
  try {
    const { appointment_date, service_id } = req.query;

    if (!appointment_date || !service_id) {
      res.status(400).json({
        message: 'appointment_date y service_id son obligatorios',
      });
      return;
    }

    const availability = await checkAvailability(
      String(appointment_date),
      Number(service_id)
    );

    res.json(availability);
  } catch (error) {
    console.error('🔥 Error al consultar disponibilidad:', error);
    res.status(500).json({
      message: 'Error interno al consultar disponibilidad',
    });
  }
};

// =========================================================================
// 3. OBTENER HORARIOS DISPONIBLES POR DÍA Y SERVICIO
// =========================================================================
export const getAvailableSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const { date, service_id } = req.query;

    if (!date || !service_id) {
      res.status(400).json({
        message: 'date y service_id son obligatorios',
      });
      return;
    }

    const serviceResult = await pool.query(
      `
      SELECT id, name, description, price, duration_minutes, is_active
      FROM operations.services
      WHERE id = $1;
      `,
      [Number(service_id)]
    );

    if (serviceResult.rows.length === 0) {
      res.status(404).json({ message: 'Servicio no encontrado' });
      return;
    }

    const service = serviceResult.rows[0];

    if (service.is_active === false) {
      res.status(409).json({ message: 'El servicio no esta activo' });
      return;
    }

    const dateKey = String(date);
    const testDate = new Date(`${dateKey}T12:00:00`);

    if (!isValidDateKey(dateKey) || Number.isNaN(testDate.getTime())) {
      res.status(400).json({ message: 'Fecha invalida' });
      return;
    }

    const settings = await getScheduleSettings();
    const daySchedule = await getScheduleForDate(testDate, settings);
    const maxBookingDateKey = getMaxBookingDateKey(settings);
    const now = new Date();

    if (dateKey > maxBookingDateKey) {
      res.json({
        date,
        service,
        available_slots: [],
        all_slots: [],
        message: `Solo se puede agendar dentro de los proximos ${settings.max_booking_days} dias`,
      });
      return;
    }

    if (!daySchedule.isOpen || !daySchedule.open || !daySchedule.close) {
      res.json({
        date,
        service,
        available_slots: [],
        all_slots: [],
        message: daySchedule.reason,
      });
      return;
    }

    const openDate = new Date(`${dateKey}T${daySchedule.open}:00`);
    const closeDate = new Date(`${dateKey}T${daySchedule.close}:00`);
    const busyIntervals = await getBusyIntervals(openDate, closeDate);
    const intervalMinutes = Number(settings.slot_interval_minutes || 30);
    const capacity = Number(settings.max_simultaneous_appointments || MAX_SIMULTANEOUS_APPOINTMENTS);

    const allSlots = [];
    const availableSlots = [];

    let current = new Date(openDate);

    while (current < closeDate) {
      const startDate = new Date(current);
      const endDate = addMinutes(startDate, Number(service.duration_minutes));

      if (endDate > closeDate) {
        allSlots.push({
          time: formatDateForPostgres(startDate).substring(11, 16),
          appointment_date: formatDateForPostgres(startDate),
          appointment_end: formatDateForPostgres(endDate),
          available: false,
          conflicts: 0,
          reason: 'El servicio ya no cabe antes del cierre',
        });

        current = addMinutes(current, intervalMinutes);
        continue;
      }

      if (startDate <= now) {
        allSlots.push({
          time: formatDateForPostgres(startDate).substring(11, 16),
          appointment_date: formatDateForPostgres(startDate),
          appointment_end: formatDateForPostgres(endDate),
          available: false,
          conflicts: 0,
          reason: 'Horario pasado',
        });

        current = addMinutes(current, intervalMinutes);
        continue;
      }

      const conflicts = countOverlappingIntervals(busyIntervals, startDate, endDate);

      const slot = {
        time: formatDateForPostgres(startDate).substring(11, 16),
        appointment_date: formatDateForPostgres(startDate),
        appointment_end: formatDateForPostgres(endDate),
        available: conflicts < capacity,
        conflicts,
        reason: conflicts < capacity ? 'Disponible' : 'Ocupado',
      };

      allSlots.push(slot);

      if (slot.available) {
        availableSlots.push(slot);
      }

      current = addMinutes(current, intervalMinutes);
    }

    res.json({
      date,
      service,
      business_hours: {
        open: daySchedule.open,
        close: daySchedule.close,
      },
      available_slots: availableSlots,
      all_slots: allSlots,
    });
  } catch (error) {
    console.error('🔥 Error al obtener horarios:', error);
    res.status(500).json({
      message: 'Error interno al obtener horarios',
    });
  }
};


// =========================================================================
// 4. CREAR CITA DESDE CLIENTE WEB
// =========================================================================

export const createAppointment = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      service_id,
      appointment_date,
      deposit_amount = 0,
    } = req.body;

    const client_id = (req as any).user?.id;

    if (!client_id) {
      res.status(401).json({
        message: 'No se pudo identificar al cliente desde el token',
      });
      return;
    }

    if (!service_id || !appointment_date) {
      res.status(400).json({
        message: 'service_id y appointment_date son obligatorios',
      });
      return;
    }

    const availability = await checkAvailability(
      appointment_date,
      Number(service_id)
    );

    if (!availability.available) {
      res.status(409).json({
        message: availability.reason,
        availability,
      });
      return;
    }

    const totalAmount = Number(availability.service.price);

    const query = `
      INSERT INTO operations.appointments (
        client_id,
        stylist_id,
        service_id,
        appointment_date,
        status,
        total_amount,
        deposit_amount,
        appointment_origin
      )
      VALUES ($1, NULL, $2, $3, 'confirmed', $4, $5, 'web')
      RETURNING *;
    `;

    const result = await pool.query(query, [
      client_id,
      service_id,
      appointment_date,
      totalAmount,
      deposit_amount,
    ]);

    const clientResult = await pool.query(
      `
        SELECT full_name, email
        FROM auth.users
        WHERE id = $1
        LIMIT 1;
      `,
      [client_id]
    );

    const appointment = result.rows[0];
    const client = clientResult.rows[0];

    try {
      await sendAppointmentConfirmationEmail({
        appointmentId: Number(appointment.id),
        clientName: client?.full_name || 'Cliente',
        clientEmail: client?.email || '',
        serviceName: availability.service.name,
        appointmentDate: appointment.appointment_date,
        durationMinutes: Number(availability.service.duration_minutes || 0),
        totalAmount,
        depositAmount: Number(deposit_amount || 0),
      });
    } catch (mailError) {
      console.error('Error al enviar correo de confirmacion de cita:', mailError);
    }

    res.status(201).json({
      message: 'Cita confirmada automaticamente. Te esperamos en el horario seleccionado.',
      appointment,
    });
  } catch (error) {
    console.error('🔥 Error al crear la cita:', error);
    res.status(500).json({
      message: 'Error interno del servidor al crear la cita',
    });
  }
};

// =========================================================================
// 5. CREAR CITA MANUAL DESDE ADMINISTRADOR
// =========================================================================

export const createManualAppointment = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      client_id,
      service_id,
      appointment_date,
      deposit_amount = 0,
    } = req.body;

    if (!client_id || !service_id || !appointment_date) {
      res.status(400).json({
        message: 'client_id, service_id y appointment_date son obligatorios',
      });
      return;
    }

    const availability = await checkAvailability(
      appointment_date,
      Number(service_id)
    );

    if (!availability.available) {
      res.status(409).json({
        message: availability.reason,
        availability,
      });
      return;
    }

    const totalAmount = Number(availability.service.price);

    const query = `
      INSERT INTO operations.appointments (
        client_id,
        stylist_id,
        service_id,
        appointment_date,
        status,
        total_amount,
        deposit_amount,
        appointment_origin
      )
      VALUES ($1, NULL, $2, $3, 'confirmed', $4, $5, 'presencial')
      RETURNING *;
    `;

    const result = await pool.query(query, [
      client_id,
      service_id,
      appointment_date,
      totalAmount,
      deposit_amount,
    ]);

    res.status(201).json({
      message: 'Cita presencial confirmada automaticamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error al crear cita manual:', error);
    res.status(500).json({
      message: 'Error interno del servidor al crear cita manual',
    });
  }
};

// =========================================================================
// 6. ACTUALIZAR ESTADO DE UNA CITA
// =========================================================================

export const updateAppointmentStatus = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  let { status } = req.body;

  try {
    if (!status) {
      res.status(400).json({
        message: 'El estado es obligatorio',
      });
      return;
    }

    status = normalizeStatus(status);

    if (!VALID_DB_STATUSES.includes(status)) {
      res.status(400).json({
        message: 'Estado no válido',
        allowed_statuses: VALID_DB_STATUSES,
      });
      return;
    }

    const query = `
      UPDATE operations.appointments
      SET status = $1
      WHERE id = $2
      RETURNING *;
    `;

    const result = await pool.query(query, [status, id]);

    if (result.rows.length === 0) {
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    res.json({
      message: 'Estado actualizado correctamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error al actualizar la cita:', error);
    res.status(500).json({
      message: 'Error interno al actualizar la cita',
    });
  }
};

// =========================================================================
// 7. CERRAR CITA: FINALIZADA O NO ASISTIÓ
// =========================================================================

export const closeAppointment = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { outcome } = req.body;
  const client = await pool.connect();

  try {
    if (!outcome) {
      res.status(400).json({
        message: 'El resultado de cierre es obligatorio: completed o no_show',
      });
      return;
    }

    if (!['completed', 'no_show'].includes(outcome)) {
      res.status(400).json({
        message: 'Resultado no válido. Usa completed o no_show',
      });
      return;
    }

    await client.query('BEGIN');

    const currentResult = await client.query(
      `
      SELECT
        a.*,
        s.name AS servicio,
        u.full_name AS cliente
      FROM operations.appointments a
      LEFT JOIN operations.services s ON s.id = a.service_id
      LEFT JOIN auth.users u ON u.id = a.client_id
      WHERE a.id = $1
      FOR UPDATE;
      `,
      [id]
    );

    if (currentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    const currentAppointment = currentResult.rows[0];

    if (['completed', 'no_show', 'canceled'].includes(currentAppointment.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({
        message: 'Esta cita ya esta cerrada y no puede volver a cerrarse',
        appointment: currentAppointment,
      });
      return;
    }

    const query = `
      UPDATE operations.appointments
      SET status = $1
      WHERE id = $2
      RETURNING *;
    `;

    const result = await client.query(query, [outcome, id]);

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    const appointment = result.rows[0];
    let transaction = null;

    let message = '';

    if (outcome === 'completed') {
      const existingTransaction = await client.query(
        `
        SELECT id
        FROM public.transactions
        WHERE type = 'income'
          AND category = 'Citas'
          AND reference_id = $1
        LIMIT 1;
        `,
        [appointment.id]
      );

      if (existingTransaction.rows.length === 0) {
        const transactionResult = await client.query(
          `
          INSERT INTO public.transactions (
            type,
            amount,
            category,
            description,
            reference_id,
            transaction_date
          )
          VALUES (
            'income',
            $1,
            'Citas',
            $2,
            $3,
            CURRENT_TIMESTAMP
          )
          RETURNING *;
          `,
          [
            Number(appointment.total_amount || 0),
            `Ingreso por cita completada: ${currentAppointment.servicio || 'Servicio'} - ${currentAppointment.cliente || 'Cliente'}`,
            appointment.id,
          ]
        );

        transaction = transactionResult.rows[0];
      }

      message = 'Cita marcada como finalizada. El servicio sí se realizó.';
    }

    if (outcome === 'no_show') {
      message = 'Cita marcada como no asistió. No se registra como servicio realizado.';
    }

    await client.query('COMMIT');

    res.json({
      message,
      appointment,
      transaction,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('🔥 Error al cerrar la cita:', error);
    res.status(500).json({
      message: 'Error interno al cerrar la cita',
    });
  } finally {
    client.release();
  }
};

// =========================================================================
// 8. EDITAR FECHA/SERVICIO DE UNA CITA
// =========================================================================

export const updateAppointment = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const {
    service_id,
    appointment_date,
    deposit_amount,
  } = req.body;

  try {
    const currentQuery = `
      SELECT *
      FROM operations.appointments
      WHERE id = $1;
    `;

    const currentResult = await pool.query(currentQuery, [id]);

    if (currentResult.rows.length === 0) {
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    const currentAppointment = currentResult.rows[0];

    const newServiceId = service_id || currentAppointment.service_id;
    const newAppointmentDate = appointment_date || currentAppointment.appointment_date;

    const availability = await checkAvailability(
      String(newAppointmentDate),
      Number(newServiceId),
      Number(id)
    );

    if (!availability.available) {
      res.status(409).json({
        message: availability.reason,
        availability,
      });
      return;
    }

    const newTotalAmount = Number(availability.service.price);

    const query = `
      UPDATE operations.appointments
      SET
        service_id = $1,
        appointment_date = $2,
        total_amount = $3,
        deposit_amount = COALESCE($4, deposit_amount),
        status = 'confirmed'
      WHERE id = $5
      RETURNING *;
    `;

    const result = await pool.query(query, [
      newServiceId,
      newAppointmentDate,
      newTotalAmount,
      deposit_amount ?? null,
      id,
    ]);

    res.json({
      message: 'Cita actualizada y confirmada automaticamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error al editar cita:', error);
    res.status(500).json({
      message: 'Error interno al editar la cita',
    });
  }
};

// =========================================================================
// 9. CANCELAR CITA
// =========================================================================

export const cancelAppointment = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  try {
    const query = `
      UPDATE operations.appointments
      SET status = 'canceled'
      WHERE id = $1
      RETURNING *;
    `;

    const result = await pool.query(query, [id]);

    if (result.rows.length === 0) {
      res.status(404).json({
        message: 'Cita no encontrada',
      });
      return;
    }

    res.json({
      message: 'Cita cancelada correctamente',
      appointment: result.rows[0],
    });
  } catch (error) {
    console.error('🔥 Error al cancelar cita:', error);
    res.status(500).json({
      message: 'Error interno al cancelar la cita',
    });
  }
};
