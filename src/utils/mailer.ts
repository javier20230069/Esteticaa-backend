import nodemailer from 'nodemailer';

type MailMessage = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

const getMailTransport = () => {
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

export const sendMail = async ({ to, subject, text, html }: MailMessage) => {
  const transporter = getMailTransport();
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;

  if (!transporter || !from) {
    if (process.env.NODE_ENV !== 'production') {
      console.warn(`[DEV] Correo omitido para ${to}: ${subject}`);
      return { sent: false, reason: 'SMTP no configurado' };
    }

    throw new Error('Servicio de correo no configurado.');
  }

  await transporter.sendMail({
    from,
    to,
    subject,
    text,
    html,
  });

  return { sent: true };
};
