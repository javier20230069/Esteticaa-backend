import { Response } from 'express';
import bcrypt from 'bcryptjs';
import pool from '../config/db';
import { AuthRequest } from '../middlewares/auth.middleware';

const ensureEmployeeTables = async () => {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS operations.employee_profiles (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
            position TEXT NOT NULL DEFAULT 'Estilista',
            specialty TEXT NOT NULL DEFAULT '',
            commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
            hire_date DATE NOT NULL DEFAULT CURRENT_DATE,
            notes TEXT NOT NULL DEFAULT '',
            services JSONB NOT NULL DEFAULT '[]'::jsonb,
            weekly_schedule JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
    `);
};

const normalizeText = (value: unknown) => String(value || '').trim();
const normalizeEmail = (value: unknown) => normalizeText(value).toLowerCase();

const parseJsonArray = (value: unknown) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
};

const parseJsonObject = (value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    return {};
};

export const getEmployees = async (_req: AuthRequest, res: Response) => {
    try {
        await ensureEmployeeTables();

        const result = await pool.query(`
            SELECT
                u.id,
                u.full_name,
                u.email,
                u.phone,
                u.role,
                u.is_active,
                TO_CHAR(u.created_at, 'YYYY-MM-DD') AS fecha_registro,
                ep.position,
                ep.specialty,
                ep.commission_rate,
                TO_CHAR(ep.hire_date, 'YYYY-MM-DD') AS hire_date,
                ep.notes,
                ep.services,
                ep.weekly_schedule
            FROM auth.users u
            LEFT JOIN operations.employee_profiles ep ON ep.user_id = u.id
            WHERE u.role = 'employee'
            ORDER BY u.is_active DESC, u.full_name ASC;
        `);

        res.json(result.rows);
    } catch (error) {
        console.error('ERROR OBTENIENDO EMPLEADOS:', error);
        res.status(500).json({ error: 'Error al obtener empleados' });
    }
};

export const createEmployee = async (req: AuthRequest, res: Response) => {
    const fullName = normalizeText(req.body.full_name);
    const email = normalizeEmail(req.body.email);
    const phone = normalizeText(req.body.phone);
    const position = normalizeText(req.body.position) || 'Estilista';
    const specialty = normalizeText(req.body.specialty);
    const commissionRate = Number(req.body.commission_rate || 0);
    const hireDate = normalizeText(req.body.hire_date) || new Date().toISOString().slice(0, 10);
    const notes = normalizeText(req.body.notes);
    const services = parseJsonArray(req.body.services);
    const weeklySchedule = parseJsonObject(req.body.weekly_schedule);
    const temporaryPassword = normalizeText(req.body.temporary_password) || `Empleado${new Date().getFullYear()}@`;

    if (!fullName || !email) {
        return res.status(400).json({ error: 'Nombre y correo son obligatorios' });
    }

    const client = await pool.connect();

    try {
        await ensureEmployeeTables();
        await client.query('BEGIN');

        const existing = await client.query(
            'SELECT id FROM auth.users WHERE email = $1 LIMIT 1',
            [email]
        );

        let userId: number;

        if (existing.rows.length > 0) {
            userId = existing.rows[0].id;
            await client.query(
                `UPDATE auth.users
                 SET full_name = $1, phone = $2, role = 'employee', is_active = TRUE
                 WHERE id = $3`,
                [fullName, phone, userId]
            );
        } else {
            const hashedPassword = await bcrypt.hash(temporaryPassword, 10);
            const created = await client.query(
                `INSERT INTO auth.users (full_name, email, phone, password_hash, role, is_active)
                 VALUES ($1, $2, $3, $4, 'employee', TRUE)
                 RETURNING id`,
                [fullName, email, phone, hashedPassword]
            );
            userId = created.rows[0].id;
        }

        await client.query(
            `INSERT INTO operations.employee_profiles (
                user_id, position, specialty, commission_rate, hire_date, notes, services, weekly_schedule
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
             ON CONFLICT (user_id) DO UPDATE SET
                position = EXCLUDED.position,
                specialty = EXCLUDED.specialty,
                commission_rate = EXCLUDED.commission_rate,
                hire_date = EXCLUDED.hire_date,
                notes = EXCLUDED.notes,
                services = EXCLUDED.services,
                weekly_schedule = EXCLUDED.weekly_schedule,
                updated_at = NOW()`,
            [
                userId,
                position,
                specialty,
                commissionRate,
                hireDate,
                notes,
                JSON.stringify(services),
                JSON.stringify(weeklySchedule),
            ]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Empleado guardado correctamente',
            temporary_password: existing.rows.length > 0 ? null : temporaryPassword,
        });
    } catch (error: any) {
        await client.query('ROLLBACK');
        console.error('ERROR CREANDO EMPLEADO:', error);

        if (error.code === '23505') {
            return res.status(400).json({ error: 'El correo ya esta registrado' });
        }

        res.status(500).json({ error: 'Error al guardar empleado' });
    } finally {
        client.release();
    }
};

export const updateEmployee = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const fullName = normalizeText(req.body.full_name);
    const email = normalizeEmail(req.body.email);
    const phone = normalizeText(req.body.phone);
    const position = normalizeText(req.body.position) || 'Estilista';
    const specialty = normalizeText(req.body.specialty);
    const commissionRate = Number(req.body.commission_rate || 0);
    const hireDate = normalizeText(req.body.hire_date) || new Date().toISOString().slice(0, 10);
    const notes = normalizeText(req.body.notes);
    const services = parseJsonArray(req.body.services);
    const weeklySchedule = parseJsonObject(req.body.weekly_schedule);
    const isActive = typeof req.body.is_active === 'boolean'
        ? req.body.is_active
        : String(req.body.is_active ?? 'true') === 'true';

    if (!fullName || !email) {
        return res.status(400).json({ error: 'Nombre y correo son obligatorios' });
    }

    const client = await pool.connect();

    try {
        await ensureEmployeeTables();
        await client.query('BEGIN');

        const updatedUser = await client.query(
            `UPDATE auth.users
             SET full_name = $1,
                 email = $2,
                 phone = $3,
                 role = 'employee',
                 is_active = $4
             WHERE id = $5
             RETURNING id`,
            [fullName, email, phone, isActive, id]
        );

        if (updatedUser.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Empleado no encontrado' });
        }

        await client.query(
            `INSERT INTO operations.employee_profiles (
                user_id, position, specialty, commission_rate, hire_date, notes, services, weekly_schedule
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
             ON CONFLICT (user_id) DO UPDATE SET
                position = EXCLUDED.position,
                specialty = EXCLUDED.specialty,
                commission_rate = EXCLUDED.commission_rate,
                hire_date = EXCLUDED.hire_date,
                notes = EXCLUDED.notes,
                services = EXCLUDED.services,
                weekly_schedule = EXCLUDED.weekly_schedule,
                updated_at = NOW()`,
            [
                id,
                position,
                specialty,
                commissionRate,
                hireDate,
                notes,
                JSON.stringify(services),
                JSON.stringify(weeklySchedule),
            ]
        );

        await client.query('COMMIT');

        res.json({ message: 'Empleado actualizado correctamente' });
    } catch (error: any) {
        await client.query('ROLLBACK');
        console.error('ERROR ACTUALIZANDO EMPLEADO:', error);

        if (error.code === '23505') {
            return res.status(400).json({ error: 'El correo ya esta registrado por otro usuario' });
        }

        res.status(500).json({ error: 'Error al actualizar empleado' });
    } finally {
        client.release();
    }
};

export const toggleEmployeeStatus = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;

    try {
        const result = await pool.query(
            `UPDATE auth.users
             SET is_active = NOT is_active
             WHERE id = $1 AND role = 'employee'
             RETURNING id, full_name, is_active`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Empleado no encontrado' });
        }

        res.json({ message: 'Estado del empleado actualizado', employee: result.rows[0] });
    } catch (error) {
        console.error('ERROR CAMBIANDO ESTADO DE EMPLEADO:', error);
        res.status(500).json({ error: 'Error al cambiar estado del empleado' });
    }
};

export const getEmployeeOptions = async (_req: AuthRequest, res: Response) => {
    try {
        await ensureEmployeeTables();

        const result = await pool.query(`
            SELECT u.id, u.full_name, ep.position, ep.specialty
            FROM auth.users u
            LEFT JOIN operations.employee_profiles ep ON ep.user_id = u.id
            WHERE u.role = 'employee' AND u.is_active = TRUE
            ORDER BY u.full_name ASC;
        `);

        res.json(result.rows);
    } catch (error) {
        console.error('ERROR OBTENIENDO OPCIONES DE EMPLEADOS:', error);
        res.status(500).json({ error: 'Error al obtener empleados' });
    }
};
