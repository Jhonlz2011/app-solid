import { Resend } from 'resend';
import { env } from '../../config/env';
import { adminDb } from '../db';
import { emailLogs } from '@app/schema/tables';

// Solo instanciamos el cliente de envío si existe RESEND_API_KEY
const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
// Instancia dedicada para verificación offline de webhooks (standardwebhooks embebido en Resend v6)
const resendWebhookClient = resend ?? new Resend('re_webhook_verifier_only');
const SENDER_EMAIL = 'Zelys <no-reply@zelys.app>';
const EMAIL_LOGO_URL = `${(env.NEXT_PUBLIC_CDN_URL || 'https://cdn.zelys.app').replace(/\/$/, '')}/brand/zelys-logo-email.png`;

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
  preheader?: string;
  heading: string;
  bodyHtml: string;
  ctaLabel: string;
  ctaUrl: string;
  ctaHelperText?: string;
  footerHtml: string;
}): string {
  const safeTitle = escapeHtml(opts.title);
  const safePreheader = escapeHtml(opts.preheader ?? opts.heading);
  const safeHeading = escapeHtml(opts.heading);
  const safeCtaLabel = escapeHtml(opts.ctaLabel);
  const safeCtaUrl = escapeHtml(opts.ctaUrl);
  const safeHelper = escapeHtml(opts.ctaHelperText ?? 'Si el botón no abre directamente, copia este enlace en tu navegador:');
  const safeLogoUrl = escapeHtml(EMAIL_LOGO_URL);

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${safeTitle}</title>
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f1f5f9; color: #1e293b; margin: 0; padding: 0; -webkit-font-smoothing: antialiased; }
    .outer-wrap { width: 100%; background-color: #f1f5f9; padding: 36px 12px; }
    .container { max-width: 580px; width: 100%; margin: 0 auto; background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; }
    .brand-bar { height: 4px; background: linear-gradient(90deg, #0D86C8 0%, #12B7CA 50%, #1AD6CC 100%); background-color: #0D86C8; }
    .inner { padding: 36px 32px 32px 32px; }
    h1 { font-size: 22px; font-weight: 700; color: #0f172a; margin: 0 0 16px 0; text-align: center; letter-spacing: -0.02em; }
    p { font-size: 15px; line-height: 1.65; color: #475569; margin: 0 0 18px 0; }
    .card { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin: 22px 0; }
    .card-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; margin-bottom: 6px; }
    .card-company { font-size: 18px; font-weight: 700; color: #0f172a; margin-bottom: 12px; }
    .cred-row { font-size: 14px; color: #334155; margin: 6px 0; }
    .callout-success { background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 14px 16px; margin: 22px 0; font-size: 14px; color: #166534; line-height: 1.55; }
    .callout-info { background-color: #f0f9ff; border: 1px solid #bae6fd; border-radius: 10px; padding: 14px 16px; margin: 22px 0; font-size: 14px; color: #0c4a6e; line-height: 1.55; }
    .link-fallback { background-color: #f8fafc; border-radius: 8px; padding: 12px 14px; font-size: 12px; word-break: break-all; color: #64748b; border: 1px solid #e2e8f0; margin-top: 8px; }
    .link-fallback a { color: #0D86C8; text-decoration: none; }
    .footer { margin-top: 32px; padding-top: 20px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.6; }
    @media (prefers-color-scheme: dark) {
      body, .outer-wrap { background-color: #0b1120 !important; color: #e2e8f0 !important; }
      .container { background-color: #111827 !important; border-color: #1e293b !important; }
      h1, .card-company, .wordmark-main { color: #f8fafc !important; }
      p, .cred-row { color: #cbd5e1 !important; }
      .card, .link-fallback { background-color: #0f172a !important; border-color: #1e293b !important; }
      .footer { border-top-color: #1e293b !important; color: #64748b !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;">
  <div style="display:none;font-size:1px;color:#f1f5f9;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;">${safePreheader}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="outer-wrap" style="background-color:#f1f5f9;padding:36px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="580" class="container" style="max-width:580px;width:100%;background-color:#ffffff;border-radius:16px;border:1px solid #e2e8f0;overflow:hidden;">
          <tr>
            <td class="brand-bar" style="height:4px;background-color:#0D86C8;background:linear-gradient(90deg,#0D86C8 0%,#12B7CA 50%,#1AD6CC 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>
          <tr>
            <td class="inner" style="padding:36px 32px 32px 32px;">
              <!-- Header Brand (PNG @2x hosted on R2 CDN — Gmail/Outlook/Apple Mail safe) -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 28px auto;">
                <tr>
                  <td valign="middle" style="padding-right:10px;">
                    <img src="${safeLogoUrl}" alt="Zelys" width="40" height="40" style="display:block;width:40px;height:40px;border:0;outline:none;text-decoration:none;" />
                  </td>
                  <td valign="middle">
                    <span class="wordmark-main" style="font-size:24px;font-weight:800;color:#0f172a;letter-spacing:-0.03em;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">Zelys<span style="color:#0D86C8;font-weight:700;">ERP</span></span>
                  </td>
                </tr>
              </table>

              <h1 style="font-size:22px;font-weight:700;color:#0f172a;margin:0 0 16px 0;text-align:center;">${safeHeading}</h1>
              ${opts.bodyHtml}

              <!-- Bulletproof CTA Button -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:28px auto;">
                <tr>
                  <td align="center" bgcolor="#0D86C8" style="border-radius:10px;background-color:#0D86C8;">
                    <a href="${safeCtaUrl}" target="_blank" style="display:inline-block;padding:13px 34px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">${safeCtaLabel}</a>
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 6px 0;font-size:13px;color:#64748b;">${safeHelper}</p>
              <div class="link-fallback" style="background-color:#f8fafc;border-radius:8px;padding:12px 14px;font-size:12px;word-break:break-all;color:#64748b;border:1px solid #e2e8f0;">
                <a href="${safeCtaUrl}" style="color:#0D86C8;text-decoration:none;">${safeCtaUrl}</a>
              </div>

              <div class="footer" style="margin-top:32px;padding-top:20px;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8;text-align:center;line-height:1.6;">
                ${opts.footerHtml}<br>
                © ${new Date().getFullYear()} Zelys · Plataforma Empresarial en la Nube. Todos los derechos reservados.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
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
