// src/routes/appointments.routes.ts
import { Router } from 'express';
import {
  getAppointments,
  getMyAppointments,
  cancelMyAppointment,
  rescheduleMyAppointment,
  upsertMyAppointmentReview,
  updateAppointmentStatus,
  closeAppointment,
  createAppointment,
  getAvailableSlots,
  getAvailabilityCalendar,
  getAppointmentScheduleSettings,
  updateAppointmentScheduleSettings,
  createScheduleBlock,
  updateScheduleBlock,
  deleteScheduleBlock,
} from '../controllers/appointments.controller';

import { verifyToken, isAdmin } from '../middlewares/auth.middleware';

const router = Router();

// Obtener todas las citas para admin
router.get('/', verifyToken, isAdmin, getAppointments);

// Obtener las citas del cliente autenticado
router.get('/my', verifyToken, getMyAppointments);

// Obtener disponibilidad mensual para calendario de cliente
router.get('/availability-calendar', verifyToken, getAvailabilityCalendar);

// Obtener horarios disponibles y ocupados
router.get('/slots', verifyToken, getAvailableSlots);

// Configuracion avanzada de agenda
router.get('/schedule/settings', verifyToken, isAdmin, getAppointmentScheduleSettings);
router.put('/schedule/settings', verifyToken, isAdmin, updateAppointmentScheduleSettings);
router.post('/schedule/blocks', verifyToken, isAdmin, createScheduleBlock);
router.put('/schedule/blocks/:id', verifyToken, isAdmin, updateScheduleBlock);
router.delete('/schedule/blocks/:id', verifyToken, isAdmin, deleteScheduleBlock);

// Cancelar cita propia del cliente
router.patch('/:id/cancel', verifyToken, cancelMyAppointment);

// Reagendar cita propia del cliente
router.patch('/:id/reschedule', verifyToken, rescheduleMyAppointment);

// Calificar cita completada propia del cliente
router.put('/:id/review', verifyToken, upsertMyAppointmentReview);

// Cerrar cita desde administracion
router.patch('/:id/close', verifyToken, isAdmin, closeAppointment);

// Cambiar estado de cita
router.put('/:id/status', verifyToken, isAdmin, updateAppointmentStatus);

// Crear cita desde cliente
router.post('/', verifyToken, createAppointment);

export default router;
