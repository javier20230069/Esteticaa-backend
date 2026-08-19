import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { OAuth2Client } from 'google-auth-library';
import pool from '../config/db';

const passwordPolicy = /^(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
const emailPolicy = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const resetCodeTtlMinutes = 10;
const googleClient = new OAuth2Client();

interface AuthUser {
    id: number;
    full_name: string;
    email: string;
    role: string;
    password_hash?: string | null;
    is_active?: boolean;
}

const ensureAuthSupportTables = async () => {
    await pool.query(`
        ALTER TABLE auth.users
            ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'local',
            ADD COLUMN IF NOT EXISTS google_sub TEXT,
            ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
            ON auth.users(google_sub)
            WHERE google_sub IS NOT NULL;

        CREATE TABLE IF NOT EXISTS auth.password_reset_codes (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
            email TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            expires_at TIMESTAMP NOT NULL,
            used_at TIMESTAMP,
            attempts INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_password_reset_codes_email
            ON auth.password_reset_codes(email);

        CREATE INDEX IF NOT EXISTS idx_password_reset_codes_user_id
            ON auth.password_reset_codes(user_id);
    `);
};

const signUserToken = (user: AuthUser) => {
    if (!process.env.JWT_SECRET) {
        throw new Error('Configuracion de seguridad incompleta.');
    }

    return jwt.sign(
        { id: user.id, role: user.role, email: user.email },
        process.env.JWT_SECRET,
        { expiresIn: '1d' }
    );
};

const buildAuthResponse = (user: AuthUser) => ({
    token: signUserToken(user),
    role: user.role,
    user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
    },
});

const createResetCode = () => crypto.randomInt(100000, 1000000).toString();

const getTransport = () => {
    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT || 587);
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;

    if (!host || !user || !pass) {
        return null;
    }

    return nodemailer.createTransport({
        host,
        port,
        secure,
        auth: { user, pass },
    });
};

const sendPasswordResetEmail = async (email: string, code: string) => {
    const transporter = getTransport();
    const from = process.env.MAIL_FROM || process.env.SMTP_USER;

    if (!transporter || !from) {
        if (process.env.NODE_ENV !== 'production') {
            console.warn(`[DEV] Codigo de recuperacion para ${email}: ${code}`);
            return;
        }

        throw new Error('Servicio de correo no configurado.');
    }

    await transporter.sendMail({
        from,
        to: email,
        subject: 'Codigo para recuperar tu contrasena',
        text: `Tu codigo para recuperar tu contrasena es ${code}. Caduca en ${resetCodeTtlMinutes} minutos.`,
        html: `
            <div style="font-family:Arial,sans-serif;background:#faf6f0;padding:24px;color:#2e1a0e">
                <div style="max-width:520px;margin:auto;background:#fff;border:1px solid #eadbc6;border-radius:16px;padding:28px">
                    <h2 style="margin:0 0 12px">Ezequiel Castillo Hair Designer</h2>
                    <p>Usa este codigo para recuperar tu contrasena:</p>
                    <p style="font-size:32px;letter-spacing:8px;font-weight:700;color:#8b4c38;margin:20px 0">${code}</p>
                    <p>Caduca en ${resetCodeTtlMinutes} minutos. Si no solicitaste este cambio, ignora este correo.</p>
                </div>
            </div>
        `,
    });
};

export const register = async (req: Request, res: Response) => {
    const fullName = String(req.body?.full_name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const phone = String(req.body?.phone || '').trim();

    if (fullName.length < 3) {
        return res.status(400).json({ error: 'El nombre debe tener al menos 3 caracteres' });
    }

    if (!emailPolicy.test(email)) {
        return res.status(400).json({ error: 'Correo electronico invalido' });
    }

    if (!passwordPolicy.test(password)) {
        return res.status(400).json({
            error: 'La contrasena debe tener minimo 8 caracteres, una mayuscula, un numero y un caracter especial',
        });
    }

    if (phone && !/^[0-9+\-\s()]{7,20}$/.test(phone)) {
        return res.status(400).json({ error: 'Telefono invalido' });
    }

    try {
        await ensureAuthSupportTables();

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const result = await pool.query(
            `INSERT INTO auth.users (full_name, email, password_hash, phone, role, auth_provider)
             VALUES ($1, $2, $3, $4, 'client', 'local')
             RETURNING id, full_name, email, role`,
            [fullName, email, hashedPassword, phone]
        );

        res.status(201).json({ message: 'Usuario registrado', user: result.rows[0] });
    } catch (error: any) {
        console.error('ERROR AL REGISTRAR:', error);

        if (error.code === '23505') {
            return res.status(400).json({ error: 'El correo ya esta registrado' });
        }

        res.status(500).json({ error: 'Error del servidor al registrar usuario' });
    }
};

export const login = async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    try {
        await ensureAuthSupportTables();

        const result = await pool.query<AuthUser>(
            'SELECT * FROM auth.users WHERE email = $1',
            [email]
        );

        if (result.rows.length === 0) {
            return res.status(400).json({ error: 'Usuario no encontrado' });
        }

        const user = result.rows[0];

        if (user.is_active === false) {
            return res.status(403).json({
                error: 'Tu cuenta ha sido suspendida. Por favor, contacta a la administracion de la estetica.',
            });
        }

        if (!user.password_hash) {
            return res.status(400).json({ error: 'Esta cuenta no tiene contrasena local. Inicia con Google.' });
        }

        const validPassword = await bcrypt.compare(password, user.password_hash);

        if (!validPassword) {
            return res.status(400).json({ error: 'Contrasena incorrecta' });
        }

        await pool.query('UPDATE auth.users SET last_login_at = NOW() WHERE id = $1', [user.id]);

        res.json({ message: 'Bienvenido', ...buildAuthResponse(user) });
    } catch (error) {
        console.error('ERROR AL INICIAR SESION:', error);
        const message = error instanceof Error ? error.message : 'Error del servidor';
        res.status(500).json({ error: message });
    }
};

export const requestPasswordReset = async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const genericMessage = 'Si el correo existe, te enviaremos un codigo de recuperacion.';

    if (!emailPolicy.test(email)) {
        return res.status(400).json({ error: 'Correo electronico invalido' });
    }

    try {
        await ensureAuthSupportTables();

        const userResult = await pool.query<AuthUser>(
            'SELECT id, email, is_active FROM auth.users WHERE email = $1',
            [email]
        );
        const user = userResult.rows[0];

        if (!user || user.is_active === false) {
            return res.json({ message: genericMessage });
        }

        const recentResult = await pool.query(
            `
                SELECT COUNT(*)::int AS total
                FROM auth.password_reset_codes
                WHERE user_id = $1
                AND used_at IS NULL
                AND created_at > NOW() - INTERVAL '15 minutes';
            `,
            [user.id]
        );

        if (Number(recentResult.rows[0]?.total || 0) >= 3) {
            return res.json({ message: genericMessage });
        }

        const code = createResetCode();
        const codeHash = await bcrypt.hash(code, 10);

        await pool.query(
            `
                INSERT INTO auth.password_reset_codes (user_id, email, code_hash, expires_at)
                VALUES ($1, $2, $3, NOW() + ($4 || ' minutes')::interval);
            `,
            [user.id, email, codeHash, resetCodeTtlMinutes]
        );

        await sendPasswordResetEmail(email, code);

        res.json({ message: genericMessage });
    } catch (error) {
        console.error('ERROR ENVIANDO CODIGO DE RECUPERACION:', error);
        res.status(500).json({ error: 'No se pudo enviar el codigo. Intenta mas tarde.' });
    }
};

export const resetPasswordWithCode = async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const password = String(req.body?.password || '');

    if (!emailPolicy.test(email)) {
        return res.status(400).json({ error: 'Correo electronico invalido' });
    }

    if (!/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'El codigo debe tener 6 numeros.' });
    }

    if (!passwordPolicy.test(password)) {
        return res.status(400).json({
            error: 'La contrasena debe tener minimo 8 caracteres, una mayuscula, un numero y un caracter especial',
        });
    }

    try {
        await ensureAuthSupportTables();

        const userResult = await pool.query<AuthUser>(
            'SELECT id, email, is_active FROM auth.users WHERE email = $1',
            [email]
        );
        const user = userResult.rows[0];

        if (!user || user.is_active === false) {
            return res.status(400).json({ error: 'Codigo invalido o expirado.' });
        }

        const codeResult = await pool.query(
            `
                SELECT id, code_hash, attempts
                FROM auth.password_reset_codes
                WHERE user_id = $1
                AND email = $2
                AND used_at IS NULL
                AND expires_at > NOW()
                ORDER BY created_at DESC
                LIMIT 1;
            `,
            [user.id, email]
        );
        const resetRecord = codeResult.rows[0];

        if (!resetRecord || Number(resetRecord.attempts || 0) >= 5) {
            return res.status(400).json({ error: 'Codigo invalido o expirado.' });
        }

        const validCode = await bcrypt.compare(code, resetRecord.code_hash);

        if (!validCode) {
            await pool.query(
                'UPDATE auth.password_reset_codes SET attempts = attempts + 1 WHERE id = $1',
                [resetRecord.id]
            );
            return res.status(400).json({ error: 'Codigo invalido o expirado.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        await pool.query(
            `
                UPDATE auth.users
                SET password_hash = $1,
                    email_verified = TRUE,
                    auth_provider = CASE
                        WHEN auth_provider = 'google' THEN 'local_google'
                        ELSE auth_provider
                    END
                WHERE id = $2;
            `,
            [hashedPassword, user.id]
        );

        await pool.query(
            'UPDATE auth.password_reset_codes SET used_at = NOW() WHERE id = $1',
            [resetRecord.id]
        );

        res.json({ message: 'Contrasena actualizada. Ya puedes iniciar sesion.' });
    } catch (error) {
        console.error('ERROR RESTABLECIENDO CONTRASENA:', error);
        res.status(500).json({ error: 'Error del servidor al restablecer contrasena.' });
    }
};

export const googleAuth = async (req: Request, res: Response) => {
    const credential = String(req.body?.credential || '').trim();
    const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();

    if (!googleClientId) {
        return res.status(500).json({ error: 'Google Login no esta configurado en el backend.' });
    }

    if (!credential) {
        return res.status(400).json({ error: 'Token de Google requerido.' });
    }

    try {
        await ensureAuthSupportTables();

        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: googleClientId,
        });
        const payload = ticket.getPayload();

        if (!payload?.email || !payload.sub) {
            return res.status(400).json({ error: 'No se pudo leer la cuenta de Google.' });
        }

        if (payload.email_verified === false) {
            return res.status(403).json({ error: 'Tu correo de Google no esta verificado.' });
        }

        const email = payload.email.toLowerCase();
        const fullName = payload.name || email.split('@')[0];

        const existingResult = await pool.query<AuthUser>(
            'SELECT * FROM auth.users WHERE email = $1 OR google_sub = $2 LIMIT 1',
            [email, payload.sub]
        );

        let user = existingResult.rows[0];

        if (user?.is_active === false) {
            return res.status(403).json({
                error: 'Tu cuenta ha sido suspendida. Por favor, contacta a la administracion de la estetica.',
            });
        }

        if (user) {
            const updatedResult = await pool.query<AuthUser>(
                `
                    UPDATE auth.users
                    SET google_sub = COALESCE(google_sub, $1),
                        email_verified = TRUE,
                        auth_provider = CASE
                            WHEN auth_provider = 'local' THEN 'local_google'
                            WHEN auth_provider IS NULL THEN 'google'
                            ELSE auth_provider
                        END,
                        last_login_at = NOW()
                    WHERE id = $2
                    RETURNING id, full_name, email, role, is_active;
                `,
                [payload.sub, user.id]
            );

            user = updatedResult.rows[0];
        } else {
            const randomPasswordHash = await bcrypt.hash(crypto.randomUUID(), 10);

            const createdResult = await pool.query<AuthUser>(
                `
                    INSERT INTO auth.users (
                        full_name,
                        email,
                        password_hash,
                        phone,
                        role,
                        auth_provider,
                        google_sub,
                        email_verified,
                        last_login_at
                    )
                    VALUES ($1, $2, $3, '', 'client', 'google', $4, TRUE, NOW())
                    RETURNING id, full_name, email, role, is_active;
                `,
                [fullName, email, randomPasswordHash, payload.sub]
            );

            user = createdResult.rows[0];
        }

        res.json({ message: 'Bienvenido con Google', ...buildAuthResponse(user) });
    } catch (error) {
        console.error('ERROR CON GOOGLE AUTH:', error);
        res.status(401).json({ error: 'No se pudo iniciar sesion con Google.' });
    }
};
