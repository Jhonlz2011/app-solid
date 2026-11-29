import { Resend } from 'resend';
import { env } from '../../config/env';
import { adminDb } from '../db';
import { emailLogs } from '@app/schema/tables';

// Solo instanciamos el cliente de envío si existe RESEND_API_KEY
const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
// Instancia dedicada para verificación offline de webhooks (standardwebhooks embebido en Resend v6)
const resendWebhookClient = resend ?? new Resend('re_webhook_verifier_only');
const SENDER_EMAIL = 'Zelys <no-reply@zelys.app>';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function verifyResendWebhook(options: {
  payload: string;
  headers: { id: string; timestamp: string; signature: string };
  webhookSecret: string;
}) {
  return resendWebhookClient.webhooks.verify(options);
}

function renderEmailLayout(opts: {
  title: string;
  heading: string;
  bodyHtml: string;
  ctaLabel: string;
  ctaUrl: string;
  ctaHelperText?: string;
  footerHtml: string;
}): string {
  const safeTitle = escapeHtml(opts.title);
  const safeHeading = escapeHtml(opts.heading);
  const safeCtaLabel = escapeHtml(opts.ctaLabel);
  const safeCtaUrl = escapeHtml(opts.ctaUrl);
  const safeHelper = escapeHtml(opts.ctaHelperText ?? 'Si el botón no abre directamente, copia este enlace en tu navegador:');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f4f7fb; color: #1e293b; margin: 0; padding: 40px 10px; }
    .container { max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; padding: 40px 30px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05), 0 2px 4px -2px rgba(0, 0, 0, 0.05); border: 1px solid #e2e8f0; }
    .logo-wrapper { text-align: center; margin-bottom: 30px; }
    .logo { font-size: 26px; font-weight: 800; color: #2563eb; letter-spacing: -0.025em; }
    h1 { font-size: 22px; font-weight: 700; color: #0f172a; margin-top: 0; margin-bottom: 16px; text-align: center; }
    p { font-size: 15px; line-height: 1.6; color: #475569; margin-bottom: 20px; }
    .card { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin: 24px 0; }
    .card-title { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; margin-bottom: 8px; }
    .card-company { font-size: 18px; font-weight: 700; color: #0f172a; margin-bottom: 12px; }
    .cred-row { font-size: 14px; color: #334155; margin: 6px 0; }
    .callout-success { background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 14px 16px; margin: 24px 0; font-size: 14px; color: #166534; line-height: 1.5; }
    .callout-info { background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 14px 16px; margin: 24px 0; font-size: 14px; color: #1e40af; line-height: 1.5; }
    .btn-container { text-align: center; margin: 30px 0; }
    .btn { display: inline-block; background-color: #2563eb; color: #ffffff !important; text-decoration: none; padding: 13px 36px; font-weight: 600; font-size: 15px; border-radius: 10px; }
    .btn:hover { background-color: #1d4ed8; }
    .link-fallback { background-color: #f8fafc; border-radius: 8px; padding: 12px; font-size: 13px; word-break: break-all; color: #64748b; border: 1px solid #e2e8f0; margin-top: 12px; }
    .link-fallback a { color: #2563eb; text-decoration: none; }
    .footer { margin-top: 40px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="container">
    <div class="logo-wrapper">
      <span class="logo">Zelys<span style="color: #64748b;">ERP</span></span>
    </div>
    <h1>${safeHeading}</h1>
    ${opts.bodyHtml}
    <div class="btn-container">
      <a href="${safeCtaUrl}" class="btn">${safeCtaLabel}</a>
    </div>
    <p style="margin-bottom: 4px;">${safeHelper}</p>
    <div class="link-fallback">
      <a href="${safeCtaUrl}">${safeCtaUrl}</a>
    </div>
    <div class="footer">
      ${opts.footerHtml}<br>
      © 2026 Zelys. Todos los derechos reservados.
    </div>
  </div>
</body>
</html>`;
}

function renderRoleBadges(roleNames: string[]): string {
  const safeRoles = roleNames.length > 0 ? roleNames : ['Colaborador'];
  return safeRoles
    .map(
      (role) =>
        `<span style="display:inline-block; background-color:#eff6ff; color:#1d4ed8; padding:4px 10px; border-radius:6px; font-size:12px; font-weight:600; margin:2px 4px 2px 0; border:1px solid #dbeafe;">${escapeHtml(role)}</span>`,
    )
    .join('');
}

export const emailService = {
  /**
   * Envía un correo electrónico genérico a través de Resend y registra en email_logs.
   */
  sendEmail: async (to: string, subject: string, htmlContent: string, textContent?: string) => {
    if (!resend) {
      console.warn('⚠️ RESEND_API_KEY no configurada. Saltando envío de correo a:', to);
      return { id: 'mock-id' };
    }

    try {
      const { data, error } = await resend.emails.send({
        from: SENDER_EMAIL,
        to: [to],
        subject,
        html: htmlContent,
        ...(textContent ? { text: textContent } : {}),
      });

      if (error) {
        console.error('❌ Error desde la API de Resend:', error);
        throw error;
      }

      if (data?.id) {
        await adminDb.insert(emailLogs).values({
          toEmail: to,
          subject,
          status: 'sent',
          eventType: 'email.sent',
          resendId: data.id,
        }).catch((err) => console.warn('[EmailService] Failed to insert initial email log:', err));
      }

      if (env.NODE_ENV !== 'production') {
        console.log(`✉️ Correo enviado a ${to}. ID Resend: ${data?.id}`);
      }
      return data;
    } catch (error) {
      console.error('❌ Excepción enviando correo vía Resend:', error);
      throw error;
    }
  },

  /**
   * Envía la plantilla de verificación de cuenta.
   */
  sendVerificationEmail: async (toEmail: string, verificationLink: string, userName?: string) => {
    const rawDisplayName = (userName && userName !== 'undefined') ? userName : toEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);

    const htmlContent = renderEmailLayout({
      title: 'Verifica tu cuenta en Zelys ERP',
      heading: 'Verifica tu dirección de correo',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>Gracias por registrar tu empresa en Zelys ERP. Para completar el registro y poder acceder a los módulos de gestión (inventario, facturación electrónica, proveedores), debes verificar tu dirección de correo electrónico haciendo clic en el siguiente botón:</p>
        <p>Este enlace es de un solo uso y expirará en 24 horas por motivos de seguridad.</p>
      `,
      ctaLabel: 'Confirmar Correo Electrónico',
      ctaUrl: verificationLink,
      ctaHelperText: 'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerHtml: 'Este es un correo automático, por favor no respondas a este mensaje.',
    });

    const textContent = `Hola ${rawDisplayName},\n\nVerifica tu correo en Zelys ERP abriendo este enlace (válido por 24 horas):\n${verificationLink}\n`;
    return await emailService.sendEmail(toEmail, 'Verifica tu cuenta en Zelys ERP', htmlContent, textContent);
  },

  /**
   * Envía la plantilla de restablecimiento de contraseña.
   */
  sendPasswordResetEmail: async (toEmail: string, resetLink: string, userName?: string) => {
    const rawDisplayName = (userName && userName !== 'undefined') ? userName : toEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);

    const htmlContent = renderEmailLayout({
      title: 'Restablecer contraseña - Zelys ERP',
      heading: 'Restablece tu contraseña',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>Hemos recibido una solicitud para restablecer la contraseña de tu cuenta en Zelys ERP. Para crear una nueva contraseña, haz clic en el siguiente botón:</p>
        <p>Este enlace expirará en 1 hora por seguridad. Si no solicitaste este cambio, puedes ignorar este mensaje.</p>
      `,
      ctaLabel: 'Restablecer Contraseña',
      ctaUrl: resetLink,
      ctaHelperText: 'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerHtml: 'Este es un correo automático, por favor no respondas a este mensaje.',
    });

    const textContent = `Hola ${rawDisplayName},\n\nRestablece tu contraseña en Zelys ERP usando este enlace (válido por 1 hora):\n${resetLink}\n\nSi no solicitaste este cambio, ignora este mensaje.\n`;
    return await emailService.sendEmail(toEmail, 'Restablecer contraseña - Zelys ERP', htmlContent, textContent);
  },

  /**
   * Envía la confirmación de seguridad al correo ACTUAL antes de cambiar a uno nuevo (2 pasos).
   */
  sendChangeEmailConfirmationEmail: async (
    toCurrentEmail: string,
    payload: {
      newEmail: string;
      confirmationUrl: string;
      userName?: string;
    },
  ) => {
    const rawDisplayName = (payload.userName && payload.userName !== 'undefined') ? payload.userName : toCurrentEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);
    const safeNewEmail = escapeHtml(payload.newEmail);

    const htmlContent = renderEmailLayout({
      title: 'Confirma el cambio de correo - Zelys ERP',
      heading: 'Confirma tu solicitud de cambio de correo',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>Hemos recibido una solicitud para cambiar la dirección de correo electrónico de tu cuenta en Zelys ERP a <strong>${safeNewEmail}</strong>.</p>
        <div class="callout-info">
          🔐 <strong>Verificación en dos pasos:</strong><br>
          Para autorizar este cambio, haz clic en el botón inferior. Después enviaremos un enlace de verificación a <strong>${safeNewEmail}</strong> para completar la actualización.
        </div>
        <p>Si no solicitaste este cambio, ignora este correo y te recomendamos cambiar tu contraseña de inmediato.</p>
      `,
      ctaLabel: 'Aprobar Cambio de Correo',
      ctaUrl: payload.confirmationUrl,
      ctaHelperText: 'Si el botón no funciona, copia y pega este enlace en tu navegador:',
      footerHtml: 'Este es un correo de seguridad automático, por favor no respondas a este mensaje.',
    });

    const textContent = `Hola ${rawDisplayName},\n\nRecibimos una solicitud para cambiar el correo de tu cuenta en Zelys ERP a ${payload.newEmail}.\nAprueba la solicitud aquí:\n${payload.confirmationUrl}\n\nSi no solicitaste este cambio, ignora este mensaje.\n`;
    return await emailService.sendEmail(toCurrentEmail, 'Confirma el cambio de correo - Zelys ERP', htmlContent, textContent);
  },

  /**
   * Envía la plantilla de invitación corporativa para un USUARIO NUEVO con enlace seguro.
   */
  sendOrganizationInvitationEmail: async (
    toEmail: string,
    payload: {
      companyName: string;
      inviteUrl: string;
      roleNames: string[];
      userName?: string;
      inviterName?: string;
    },
  ) => {
    const rawDisplayName = (payload.userName && payload.userName !== 'undefined') ? payload.userName : toEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);
    const safeCompany = escapeHtml(payload.companyName);
    const rolesList = renderRoleBadges(payload.roleNames);
    const inviterText = payload.inviterName
      ? `<strong>${escapeHtml(payload.inviterName)}</strong> te ha invitado a formar parte del equipo de <strong>${safeCompany}</strong> en Zelys ERP.`
      : `Has sido invitado a formar parte del equipo de <strong>${safeCompany}</strong> en Zelys ERP.`;

    const htmlContent = renderEmailLayout({
      title: `Invitación a ${payload.companyName} - Zelys ERP`,
      heading: '¡Te damos la bienvenida al equipo!',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>${inviterText}</p>
        <div class="card">
          <div class="card-title">Espacio de Trabajo</div>
          <div class="card-company">${safeCompany}</div>
          <div class="card-title" style="margin-top: 12px;">Roles Asignados</div>
          <div>${rolesList}</div>
        </div>
        <div class="callout-success">
          🔐 <strong>Activación segura en un solo paso:</strong><br>
          Abre el enlace inferior para confirmar tu acceso a <strong>${safeCompany}</strong> y definir tu contraseña personal.
        </div>
      `,
      ctaLabel: 'Activar Cuenta y Entrar',
      ctaUrl: payload.inviteUrl,
      footerHtml: 'Este enlace de activación es válido por 72 horas.',
    });

    const textContent = `Hola ${rawDisplayName},\n\nHas sido invitado a unirte a ${payload.companyName} en Zelys ERP.\nActiva tu cuenta aquí (válido 72 horas):\n${payload.inviteUrl}\n`;
    return await emailService.sendEmail(toEmail, `Invitación para unirte a ${payload.companyName} - Zelys ERP`, htmlContent, textContent);
  },

  /**
   * Envía notificación cuando un USUARIO YA EXISTENTE es agregado a una nueva organización.
   */
  sendOrganizationMemberAddedEmail: async (
    toEmail: string,
    payload: {
      companyName: string;
      loginUrl: string;
      roleNames: string[];
      userName?: string;
      inviterName?: string;
    },
  ) => {
    const rawDisplayName = (payload.userName && payload.userName !== 'undefined') ? payload.userName : toEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);
    const safeCompany = escapeHtml(payload.companyName);
    const rolesList = renderRoleBadges(payload.roleNames);
    const inviterText = payload.inviterName
      ? `<strong>${escapeHtml(payload.inviterName)}</strong> te ha agregado al espacio de trabajo de <strong>${safeCompany}</strong> en Zelys ERP.`
      : `Has sido incorporado al espacio de trabajo de <strong>${safeCompany}</strong> en Zelys ERP.`;

    const htmlContent = renderEmailLayout({
      title: `Acceso concedido a ${payload.companyName} - Zelys ERP`,
      heading: 'Nuevo espacio de trabajo asignado',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>${inviterText}</p>
        <div class="card">
          <div class="card-title">Empresa</div>
          <div class="card-company">${safeCompany}</div>
          <div class="card-title" style="margin-top: 12px;">Roles Asignados</div>
          <div>${rolesList}</div>
        </div>
        <div class="callout-info">
          🔑 <strong>Acceso con tu cuenta existente:</strong><br>
          Como ya tienes una cuenta en Zelys, puedes acceder inmediatamente utilizando tu contraseña habitual o mediante Google / Microsoft.
        </div>
      `,
      ctaLabel: `Ingresar a ${payload.companyName}`,
      ctaUrl: payload.loginUrl,
      footerHtml: `Este es un correo automático de Zelys ERP para ${escapeHtml(toEmail)}.`,
    });

    const textContent = `Hola ${rawDisplayName},\n\nTienes acceso habilitado a ${payload.companyName} en Zelys ERP.\nIngresa con tu cuenta existente:\n${payload.loginUrl}\n`;
    return await emailService.sendEmail(toEmail, `Acceso habilitado en ${payload.companyName} - Zelys ERP`, htmlContent, textContent);
  },

  /**
   * Envía plantilla de credenciales directas cuando un administrador crea una cuenta.
   */
  sendDirectCredentialsEmail: async (
    toEmail: string,
    payload: {
      companyName: string;
      loginUrl: string;
      username: string;
      roleNames: string[];
      userName?: string;
      inviterName?: string;
    },
  ) => {
    const rawDisplayName = (payload.userName && payload.userName !== 'undefined') ? payload.userName : toEmail.split('@')[0];
    const safeDisplayName = escapeHtml(rawDisplayName);
    const safeCompany = escapeHtml(payload.companyName);
    const safeUsername = escapeHtml(payload.username);
    const safeEmail = escapeHtml(toEmail);
    const rolesList = renderRoleBadges(payload.roleNames);
    const inviterText = payload.inviterName
      ? `<strong>${escapeHtml(payload.inviterName)}</strong> ha configurado tu cuenta de acceso para <strong>${safeCompany}</strong> en Zelys ERP.`
      : `Tu cuenta de acceso para <strong>${safeCompany}</strong> en Zelys ERP ha sido configurada.`;

    const htmlContent = renderEmailLayout({
      title: `Tus credenciales de acceso para ${payload.companyName} - Zelys ERP`,
      heading: 'Tus credenciales de acceso',
      bodyHtml: `
        <p>Hola <strong>${safeDisplayName}</strong>,</p>
        <p>${inviterText}</p>
        <div class="card">
          <div class="card-title">Espacio de Trabajo</div>
          <div class="card-company">${safeCompany}</div>
          <div class="cred-row">👤 <strong>Usuario:</strong> @${safeUsername}</div>
          <div class="cred-row">✉️ <strong>Correo:</strong> ${safeEmail}</div>
          <div class="card-title" style="margin-top: 14px;">Roles Asignados</div>
          <div>${rolesList}</div>
        </div>
        <p>Tu administrador te ha asignado una contraseña inicial. Inicia sesión para acceder a tu panel de trabajo:</p>
      `,
      ctaLabel: `Iniciar Sesión en ${payload.companyName}`,
      ctaUrl: payload.loginUrl,
      footerHtml: `Este es un correo automático de Zelys ERP para ${safeEmail}.`,
    });

    const textContent = `Hola ${rawDisplayName},\n\nTu cuenta para ${payload.companyName} en Zelys ERP está lista.\nUsuario: @${payload.username}\nCorreo: ${toEmail}\nIngresa aquí:\n${payload.loginUrl}\n`;
    return await emailService.sendEmail(toEmail, `Credenciales de acceso para ${payload.companyName} - Zelys ERP`, htmlContent, textContent);
  },
};
