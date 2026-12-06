import { createClient } from '@supabase/supabase-js';
import { assertPlatformBusinessAccess } from './platformAccess';
import { publicWebOrigin } from '../shared/publicUrls';
import { sendClientPageLink } from './clientPageEmail';
import { deliverApprovedInvoice, sendInvoiceEmail } from './invoiceDelivery';

// ─── HTML escaping for email bodies ──────────────────────────────────────────
// Names, comments, titles and file names come from users (including clients
// via their portal link). Every value placed in an email with `safeHtml` is
// HTML-escaped unless it is itself a SafeHtml fragment built the same way, so
// user text can never inject links, buttons or markup into our emails.
class SafeHtml {
  constructor(readonly value: string) {}
  toString() { return this.value; }
}
function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function safeHtml(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let out = strings[0];
  values.forEach((v, i) => { out += (v instanceof SafeHtml ? v.value : escapeHtml(v)) + strings[i + 1]; });
  return new SafeHtml(out);
}
/** Rich-text HTML (from the editor) → readable plain text for emails. */
function richTextToPlain(html: string): string {
  return String(html ?? '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function joinHtml(parts: SafeHtml[]): SafeHtml {
  return new SafeHtml(parts.map(p => p.value).join(''));
}

const SUPABASE_URL = process.env.VITE_SUPABASE_URL || 'https://aswmcyldowvpugmfmykf.supabase.co';

function getSupabaseAdmin() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY not configured');
  return createClient(SUPABASE_URL, key, { auth: { persistSession: false } });
}

function getResendKey() {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error('RESEND_API_KEY not configured');
  return key;
}

function getSiteUrl() {
  if (process.env.VITE_PUBLIC_BASE_URL) return publicWebOrigin(process.env.VITE_PUBLIC_BASE_URL);
  if (process.env.SITE_URL) return publicWebOrigin(process.env.SITE_URL);
  if (process.env.REPLIT_DEV_DOMAIN) return `https://${process.env.REPLIT_DEV_DOMAIN}`;
  return 'http://localhost:5000';
}

async function secureProjectLink(projectId: string, baseUrl: string) {
  const { data, error } = await getSupabaseAdmin().from('projects').select('client_access_token').eq('id', projectId).single();
  if (error || !data?.client_access_token) throw new Error('Secure client links need the employee portal database migration.');
  const link = new URL(`/project/${encodeURIComponent(projectId)}`, publicWebOrigin(baseUrl));
  link.searchParams.set('access', data.client_access_token);
  return link.toString();
}

async function sendViaResend(to: string, subject: string, html: string, bcc?: string[]) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getResendKey()}`,
    },
    body: JSON.stringify({ from: process.env.RESEND_FROM_EMAIL || 'ScopeStream <onboarding@resend.dev>', to: [to], subject, html, ...(bcc?.length ? { bcc } : {}) }),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(`Resend error: ${JSON.stringify(result)}`);
  return result;
}

export function handleSendClientPageLink(body: unknown, authenticatedUserId: string) {
  return sendClientPageLink(body, authenticatedUserId, {
    db: getSupabaseAdmin(), baseUrl: getSiteUrl(),
    makeLink: secureProjectLink, send: sendViaResend,
  });
}

/**
 * Validate a Supabase JWT. Returns the user ID if valid, throws if not.
 */
export async function validateSupabaseJwt(authHeader: string | undefined): Promise<string> {
  if (!authHeader?.startsWith('Bearer ')) throw new Error('Unauthorized');
  const token = authHeader.slice(7);
  const supabase = getSupabaseAdmin();
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) throw new Error('Unauthorized');
  return user.id;
}

export interface ChangeNotificationBody {
  projectId: string;
  changeRequestId: string;
  notificationType: 'created' | 'approved' | 'declined' | 'updated' | 'deleted';
  recipientType: 'trade' | 'client';
  changeTitle: string;
  changeDescription: string;
  costImpact?: number;
  timeImpact?: string;
}

/**
 * Send a change request notification email.
 *
 * authenticatedUserId — when provided (trade flow), the user must own the project.
 * When omitted (client-public flow), the request is restricted to 'created'
 * notifications only, and the changeRequest is verified to belong to the project.
 */
export async function handleChangeNotification(
  body: ChangeNotificationBody,
  authenticatedUserId?: string
) {
  const supabase = getSupabaseAdmin();
  const { projectId, changeRequestId, notificationType, recipientType } = body;

  // Fetch project — authenticated callers must own it, unauthenticated callers just need it to exist
  const projectQuery = supabase.from('projects').select('*').eq('id', projectId);
  if (authenticatedUserId) {
    projectQuery.eq('user_id', authenticatedUserId);
  }
  const { data: project, error: projectError } = await projectQuery.single();
  if (projectError || !project) throw new Error('Project not found or access denied');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  // The change request must belong to this project. Its title, description and
  // impact are read from the database rather than trusted from the request
  // body, so a caller cannot put arbitrary text into an email.
  const { data: cr, error: crError } = await supabase
    .from('change_requests')
    .select('id,title,description,cost_impact,time_impact,status')
    .eq('id', changeRequestId).eq('project_id', projectId).single();
  if (crError || !cr) throw new Error('Change request not found');
  // Client-originated approved/declined emails must match the recorded status
  // (same rule as quote notifications) so they cannot be spoofed.
  if (!authenticatedUserId && (notificationType === 'approved' || notificationType === 'declined') && cr.status !== notificationType) {
    throw new Error('Change request status does not match notificationType');
  }
  const changeTitle: string = cr.title ?? '';
  const changeDescription = richTextToPlain(cr.description ?? '');
  const costImpact: number | undefined = cr.cost_impact == null ? undefined : Number(cr.cost_impact);
  const timeImpact: string | undefined = cr.time_impact ?? undefined;

  const { data: profile } = await supabase
    .from('profiles').select('*').eq('user_id', project.user_id).single();

  const baseUrl = getSiteUrl();

  let recipientEmail: string;
  let recipientName: string;
  let senderName: string;
  let projectUrl: string;

  if (recipientType === 'client') {
    recipientEmail = project.client_email;
    recipientName = project.client_name;
    senderName = profile?.business_name || 'Your Trade';
    projectUrl = await secureProjectLink(projectId, baseUrl);
  } else {
    recipientEmail = profile?.email;
    recipientName = profile?.contact_name || 'Trade';
    senderName = project.client_name;
    projectUrl = `${baseUrl}/manage/${projectId}`;
  }

  if (!recipientEmail) throw new Error('Recipient email not found');

  let subject: string;
  let heading: string;
  let message: string;
  let actionText: string;

  switch (notificationType) {
    case 'created':
      subject = `[${project.name}] New change request requires your attention`;
      heading = 'New Change Request';
      message = recipientType === 'client'
        ? `${senderName} has submitted a change request for your job that requires your review.`
        : `Your client ${senderName} has submitted a change request for the job.`;
      actionText = 'Review Change Request';
      break;
    case 'approved':
      subject = `[${project.name}] Your change request was approved`;
      heading = 'Change Request Approved';
      message = `Great news! ${senderName} has approved your change request.`;
      actionText = 'View Job';
      break;
    case 'declined':
      subject = `[${project.name}] Your change request was declined`;
      heading = 'Change Request Declined';
      message = `${senderName} has declined your change request. Please review the details below.`;
      actionText = 'View Job';
      break;
    default:
      throw new Error('Invalid notification type');
  }

  let impactHtml: SafeHtml | string = '';
  if (costImpact || timeImpact) {
    impactHtml = safeHtml`
      <div style="background:#f8f9fa;padding:16px;border-radius:8px;margin:16px 0">
        <h4 style="margin:0 0 8px 0;color:#374151">Impact</h4>
        ${costImpact ? safeHtml`<p style="margin:4px 0;color:#6b7280">Cost: <strong>$${costImpact.toLocaleString('en-AU', { minimumFractionDigits: 2 })}</strong></p>` : ''}
        ${timeImpact ? safeHtml`<p style="margin:4px 0;color:#6b7280">Time: <strong>${timeImpact}</strong></p>` : ''}
      </div>`;
  }

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">${heading}</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${recipientName},</p>
    <p style="margin-bottom:24px">${message}</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <h3 style="margin:0 0 8px 0;color:#1f2937">${changeTitle}</h3>
      <p style="margin:0;color:#6b7280;white-space:pre-line">${changeDescription}</p>
    </div>
    ${impactHtml}
    <div style="text-align:center;margin-top:32px">
      <a href="${projectUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">${actionText}</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent regarding job: ${project.name}<br>
      If you have questions, please contact the ${recipientType === 'client' ? 'trade' : 'client'} directly.
    </p>
  </div>
</body></html>`.value;

  return sendViaResend(recipientEmail, subject, html);
}

export async function handleSendQuoteToClient(
  body: { projectId: string; quoteId: string; isRevision?: boolean },
  authenticatedUserId: string
) {
  const supabase = getSupabaseAdmin();
  const { projectId, quoteId, isRevision } = body;

  if (!projectId || !quoteId) throw new Error('projectId and quoteId are required');

  const { data: project, error: projectError } = await supabase
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', authenticatedUserId)
    .single();
  if (projectError || !project) throw new Error('Project not found or access denied');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  if (!project.client_email) throw new Error('Client email not set on project');

  const { data: quote, error: quoteError } = await supabase
    .from('quotes')
    .select('*')
    .eq('id', quoteId)
    .eq('project_id', projectId)
    .single();
  if (quoteError || !quote) throw new Error('Quote not found');
  if (!quote.quote_token) throw new Error('Quote has no shareable token');

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', authenticatedUserId)
    .single();

  const baseUrl = getSiteUrl();
  const quoteUrl = `${baseUrl}/quote/${quote.quote_token}`;
  const projectUrl = await secureProjectLink(projectId, baseUrl);
  const tradeName = profile?.business_name || profile?.contact_name || 'Your trade';
  const clientName = project.client_name || 'there';
  const projectName = project.name;
  const quoteNumber = quote.quote_number;

  const subject = isRevision
    ? `[${projectName}] Your updated quote is ready — approval required`
    : `[${projectName}] Your quote is ready to review`;

  const heading = isRevision ? 'Quote Updated — Approval Required' : 'Your Quote is Ready';

  const bodyText = isRevision
    ? safeHtml`<strong>${tradeName}</strong> has revised your quote for <strong>${projectName}</strong>. Please review the changes and let them know if you're happy to proceed.`
    : safeHtml`<strong>${tradeName}</strong> has prepared a quote for your job <strong>${projectName}</strong>. You can review the full scope of work, accept or decline, and leave a comment.`;

  const ctaText = isRevision ? 'Review Updated Quote' : 'Review & Accept Quote';

  const revisionBannerHtml = isRevision ? safeHtml`
    <div style="background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;padding:14px 18px;margin:0 0 24px 0">
      <p style="margin:0;color:#92400e;font-size:14px;font-weight:600">Your approval is required</p>
      <p style="margin:4px 0 0 0;color:#92400e;font-size:13px">This quote has been updated since you last viewed it. Your previous response no longer applies.</p>
    </div>` : '';

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">${heading}</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${clientName},</p>
    ${revisionBannerHtml}
    <p style="margin-bottom:24px">${bodyText}</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <p style="margin:0 0 4px 0;color:#6b7280;font-size:13px;text-transform:uppercase;letter-spacing:0.05em">Quote reference</p>
      <h3 style="margin:0;color:#1f2937">${quoteNumber}</h3>
    </div>
    <div style="text-align:center;margin-top:32px">
      <a href="${quoteUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">${ctaText}</a>
    </div>
    <p style="text-align:center;margin-top:20px;color:#6b7280;font-size:14px">
      You can also <a href="${projectUrl}" style="color:#3b82f6;text-decoration:none">view your job page</a> at any time to track progress, review the scope of work and see any change requests.
    </p>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent on behalf of ${tradeName} regarding job: ${projectName}
    </p>
  </div>
</body></html>`.value;

  await sendViaResend(project.client_email, subject, html);
  return { clientName: project.client_name };
}

export async function handleSendInvoiceToClient(
  body: { projectId: string; invoiceId: string; expectedRevision?: number },
  authenticatedUserId: string
) {
  const supabase = getSupabaseAdmin();
  const { projectId, invoiceId } = body;

  if (!projectId || !invoiceId) throw new Error('projectId and invoiceId are required');

  const { data: project, error: projectError } = await supabase
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', authenticatedUserId)
    .single();
  if (projectError || !project) throw new Error('Project not found or access denied');
  await assertPlatformBusinessAccess(supabase, project.user_id);
  if (!project.client_email) throw new Error('Client email not set on project');

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', invoiceId)
    .eq('project_id', projectId)
    .single();
  if (invoiceError || !invoice) throw new Error('Invoice not found');

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', authenticatedUserId)
    .single();

  const baseUrl = getSiteUrl();
  const projectUrl = await secureProjectLink(projectId, baseUrl);
  const tradeName = profile?.business_name || profile?.contact_name || 'Your trade';
  const clientName = project.client_name || 'there';
  const projectName = project.name;
  const invoiceNumber = invoice.invoice_number;
  const total = invoice.total ?? 0;
  const dueDate = invoice.due_date;

  const fmt = (n: number) => n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const subject = `[${projectName}] Invoice ${invoiceNumber} from ${tradeName}`;

  const dueDateHtml = dueDate
    ? safeHtml`<p style="margin:4px 0;color:#6b7280;font-size:13px">Due: <strong>${new Date(dueDate).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })}</strong></p>`
    : '';

  const typeLabel = invoice.type === 'deposit' ? 'Deposit Invoice' : invoice.type === 'staged' ? 'Progress Invoice' : 'Final Invoice';

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">New Invoice</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${clientName},</p>
    <p style="margin-bottom:24px"><strong>${tradeName}</strong> has sent you an invoice for job <strong>${projectName}</strong>.</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <p style="margin:0 0 4px 0;color:#6b7280;font-size:13px;text-transform:uppercase;letter-spacing:0.05em">${typeLabel}</p>
      <h3 style="margin:0 0 8px 0;color:#1f2937">${invoiceNumber}</h3>
      <p style="margin:4px 0;font-size:22px;font-weight:700;color:#1f2937">$${fmt(total)}</p>
      ${dueDateHtml}
    </div>
    <div style="text-align:center;margin-top:32px">
      <a href="${projectUrl}#invoices" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Invoice</a>
    </div>
    <p style="text-align:center;margin-top:20px;color:#6b7280;font-size:14px">
      You can view this invoice and track your job on your <a href="${projectUrl}" style="color:#3b82f6;text-decoration:none">job page</a>.
    </p>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This invoice was sent on behalf of ${tradeName} regarding job: ${projectName}
    </p>
  </div>
</body></html>`.value;

  const key = getResendKey();
  const delivery = await deliverApprovedInvoice({
    db: supabase, projectId, invoiceId, userId: authenticatedUserId,
    expectedRevision: body.expectedRevision ?? -1,
    payload: {
      from: process.env.RESEND_FROM_EMAIL || 'ScopeStream <onboarding@resend.dev>',
      to: [project.client_email], subject, html,
    },
    send: (payload, token) => sendInvoiceEmail(payload, token, key),
  });
  return { clientName: project.client_name, ...delivery };
}

export async function handleQuoteNotification(body: {
  quoteToken: string;
  notificationType: 'approved' | 'declined';
}) {
  const supabase = getSupabaseAdmin();
  const { quoteToken, notificationType } = body;

  if (!quoteToken || typeof quoteToken !== 'string') throw new Error('quoteToken is required');
  if (notificationType !== 'approved' && notificationType !== 'declined') {
    throw new Error("notificationType must be 'approved' or 'declined'");
  }

  const { data: quote, error: quoteError } = await supabase
    .from('quotes').select('*').eq('quote_token', quoteToken).single();
  if (quoteError || !quote) throw new Error('Quote not found');

  // Security: verify quote status matches — prevents spoofed notifications
  if (quote.status !== notificationType) {
    throw new Error('Quote status does not match notificationType');
  }

  const { data: project, error: projectError } = await supabase
    .from('projects').select('*').eq('id', quote.project_id).single();
  if (projectError || !project) throw new Error('Project not found');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  const { data: profile, error: profileError } = await supabase
    .from('profiles').select('*').eq('user_id', project.user_id).single();
  if (profileError || !profile) throw new Error('Trade profile not found');

  const recipientEmail = profile.email;
  if (!recipientEmail) throw new Error('Tradesperson email not found');

  const recipientName = profile.contact_name || profile.business_name || 'there';
  const clientName = project.client_name;
  const projectName = project.name;
  const quoteNumber = quote.quote_number;
  const clientComment = quote.client_comment;

  const baseUrl = getSiteUrl();
  const projectUrl = `${baseUrl}/manage/${project.id}`;

  let subject: string;
  let heading: string;
  let message: SafeHtml;
  let statusColor: string;
  let statusIcon: string;

  if (notificationType === 'approved') {
    subject = `[${projectName}] ${clientName} has accepted your quote`;
    heading = 'Quote Accepted';
    message = safeHtml`<strong>${clientName}</strong> has accepted your quote for job <strong>${projectName}</strong>. You can now proceed with planning the work.`;
    statusColor = '#16a34a';
    statusIcon = '✓';
  } else {
    subject = `[${projectName}] ${clientName} has declined your quote`;
    heading = 'Quote Declined';
    message = safeHtml`<strong>${clientName}</strong> has declined your quote for job <strong>${projectName}</strong>.`;
    statusColor = '#dc2626';
    statusIcon = '✕';
  }

  const commentHtml = clientComment ? safeHtml`
    <div style="background:#f8f9fa;padding:16px;border-radius:8px;margin:16px 0;border-left:4px solid #6b7280">
      <h4 style="margin:0 0 8px 0;color:#374151">Client's comment</h4>
      <p style="margin:0;color:#6b7280">${clientComment}</p>
    </div>` : '';

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <div style="display:inline-block;width:48px;height:48px;border-radius:50%;background:rgba(255,255,255,0.2);line-height:48px;font-size:24px;color:white;margin-bottom:12px">${statusIcon}</div>
    <h1 style="color:white;margin:0;font-size:24px">${heading}</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${recipientName},</p>
    <p style="margin-bottom:24px">${message}</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid ${statusColor};margin:24px 0">
      <p style="margin:0 0 4px 0;color:#6b7280;font-size:13px;text-transform:uppercase;letter-spacing:0.05em">Quote</p>
      <h3 style="margin:0 0 4px 0;color:#1f2937">${quoteNumber}</h3>
      <p style="margin:0;color:#6b7280">${projectName}</p>
    </div>
    ${commentHtml}
    <div style="text-align:center;margin-top:32px">
      <a href="${projectUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Job</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent regarding job: ${projectName}<br>
      Client: ${clientName}
    </p>
  </div>
</body></html>`.value;

  return sendViaResend(recipientEmail, subject, html);
}

// ---------------------------------------------------------------------------
// Scope change notification
// ---------------------------------------------------------------------------

export async function handleSendScopeChangeNotification(
  body: { projectId: string; changeType: 'added' | 'updated' | 'removed'; itemTitle: string },
  authenticatedUserId: string
) {
  const supabase = getSupabaseAdmin();
  const { projectId, changeType, itemTitle } = body;

  const allowedChangeTypes = ['added', 'updated', 'removed'] as const;
  if (!projectId || !itemTitle) throw new Error('projectId and itemTitle are required');
  if (!allowedChangeTypes.includes(changeType as typeof allowedChangeTypes[number])) {
    throw new Error(`changeType must be one of: ${allowedChangeTypes.join(', ')}`);
  }

  const { data: project, error: projectError } = await supabase
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', authenticatedUserId)
    .single();
  if (projectError || !project) throw new Error('Project not found or access denied');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  if (!project.client_email) throw new Error('No client email on project');

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', authenticatedUserId)
    .single();

  const baseUrl = getSiteUrl();
  const projectUrl = await secureProjectLink(projectId, baseUrl);
  const tradeName = profile?.business_name || profile?.contact_name || 'Your trade';
  const clientName = project.client_name || 'there';
  const projectName = project.name;

  const actionLabels: Record<string, string> = {
    added: 'added to',
    updated: 'updated in',
    removed: 'removed from',
  };
  const actionLabel = actionLabels[changeType] ?? 'changed in';

  const subject = `[${projectName}] Scope of Works updated`;

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">Scope of Works Updated</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${clientName},</p>
    <p style="margin-bottom:24px"><strong>${tradeName}</strong> has made a change to the Scope of Works for your job <strong>${projectName}</strong>.</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <p style="margin:0 0 4px 0;color:#6b7280;font-size:13px;text-transform:uppercase;letter-spacing:0.05em">Item ${actionLabel} scope</p>
      <h3 style="margin:0;color:#1f2937">${itemTitle}</h3>
    </div>
    <div style="text-align:center;margin-top:32px">
      <a href="${projectUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Job</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent regarding job: ${projectName}
    </p>
  </div>
</body></html>`.value;

  return sendViaResend(project.client_email, subject, html);
}

// ---------------------------------------------------------------------------
// Client document upload helpers
// ---------------------------------------------------------------------------

export async function handleGetSignedUploadUrl(body: {
  projectId: string;
  fileName: string;
}) {
  const { projectId, fileName } = body;
  if (!projectId || !fileName) throw new Error('projectId and fileName are required');

  const admin = getSupabaseAdmin();

  const { data: project, error: projErr } = await admin
    .from('projects')
    .select('id,user_id')
    .eq('id', projectId)
    .single();
  if (projErr || !project) throw new Error('Project not found');
  await assertPlatformBusinessAccess(admin, project.user_id);

  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storagePath = `${projectId}/${Date.now()}-${safeName}`;

  const { data, error } = await admin.storage
    .from('project-documents')
    .createSignedUploadUrl(storagePath);

  if (error) throw new Error(`Storage error: ${error.message}`);

  return { signedUrl: data.signedUrl, token: data.token, path: data.path };
}

export async function handleRecordClientDocument(body: {
  projectId: string;
  fileName: string;
  filePath: string;
  fileType?: string;
  fileSize?: number;
}) {
  const { projectId, fileName, filePath, fileType, fileSize } = body;
  if (!projectId || !fileName || !filePath) throw new Error('projectId, fileName and filePath are required');

  const admin = getSupabaseAdmin();

  const { error } = await admin.from('project_documents').insert({
    project_id: projectId,
    file_name: fileName,
    file_url: filePath,
    file_type: fileType || null,
    file_size: fileSize || null,
    display_name: null,
  });

  if (error) throw new Error(`DB error: ${error.message}`);
  return { ok: true };
}

export async function handleDocumentUploadNotification(
  body: { projectId: string; documentNames: string[] },
  authenticatedUserId: string
) {
  const { projectId, documentNames } = body;
  if (!projectId || !documentNames?.length) throw new Error('projectId and documentNames are required');

  const supabase = getSupabaseAdmin();

  const { data: project, error: projectError } = await supabase
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('user_id', authenticatedUserId)
    .single();
  if (projectError || !project) throw new Error('Project not found or access denied');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  if (!project.client_email) throw new Error('No client email on project');

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', project.user_id)
    .single();

  const baseUrl = getSiteUrl();
  const projectUrl = await secureProjectLink(projectId, baseUrl);
  const tradeName = profile?.business_name || 'Your trade';
  const clientName = project.client_name || 'there';
  const count = documentNames.length;

  const docsListHtml = joinHtml(documentNames
    .map(n => safeHtml`<li style="margin:4px 0;color:#374151">${n}</li>`));

  const subject = `[${project.name}] ${count === 1 ? 'A new document has' : `${count} new documents have`} been shared with you`;

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">New Document${count > 1 ? 's' : ''} Shared</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${clientName},</p>
    <p style="margin-bottom:24px">${tradeName} has uploaded ${count === 1 ? 'a new document' : `${count} new documents`} to your job <strong>${project.name}</strong>.</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <h4 style="margin:0 0 10px 0;color:#1f2937">Uploaded file${count > 1 ? 's' : ''}</h4>
      <ul style="margin:0;padding-left:18px">${docsListHtml}</ul>
    </div>
    <div style="text-align:center;margin-top:32px">
      <a href="${projectUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Job</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent regarding job: ${project.name}<br>
      If you have questions, please contact your trade directly.
    </p>
  </div>
</body></html>`.value;

  return sendViaResend(project.client_email, subject, html);
}

export async function handleClientDocumentUploadNotification(
  body: { projectId: string; documentNames: string[] }
) {
  const { projectId, documentNames } = body;
  if (!projectId || !documentNames?.length) throw new Error('projectId and documentNames are required');

  const supabase = getSupabaseAdmin();

  const { data: project, error: projectError } = await supabase
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .single();
  if (projectError || !project) throw new Error('Project not found');
  await assertPlatformBusinessAccess(supabase, project.user_id);

  const { data: profile } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', project.user_id)
    .single();

  const tradeEmail = profile?.email;
  if (!tradeEmail) throw new Error('No trade email found');

  const baseUrl = getSiteUrl();
  const manageUrl = `${baseUrl}/manage/${projectId}`;
  const tradeName = profile?.contact_name || 'there';
  const clientName = project.client_name || 'Your client';
  const count = documentNames.length;

  const docsListHtml = joinHtml(documentNames
    .map(n => safeHtml`<li style="margin:4px 0;color:#374151">${n}</li>`));

  const subject = `[${project.name}] ${clientName} uploaded ${count === 1 ? 'a document' : `${count} documents`}`;

  const html = safeHtml`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;color:#374151;max-width:600px;margin:0 auto;padding:20px">
  <div style="background:linear-gradient(135deg,#3b82f6 0%,#1d4ed8 100%);padding:32px;border-radius:12px 12px 0 0;text-align:center">
    <h1 style="color:white;margin:0;font-size:24px">Client Uploaded Document${count > 1 ? 's' : ''}</h1>
  </div>
  <div style="background:white;padding:32px;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px">
    <p style="color:#6b7280;margin-bottom:24px">Hi ${tradeName},</p>
    <p style="margin-bottom:24px">${clientName} has uploaded ${count === 1 ? 'a new document' : `${count} new documents`} to the job <strong>${project.name}</strong>.</p>
    <div style="background:#f8f9fa;padding:20px;border-radius:8px;border-left:4px solid #3b82f6;margin:24px 0">
      <h4 style="margin:0 0 10px 0;color:#1f2937">Uploaded file${count > 1 ? 's' : ''}</h4>
      <ul style="margin:0;padding-left:18px">${docsListHtml}</ul>
    </div>
    <div style="text-align:center;margin-top:32px">
      <a href="${manageUrl}" style="display:inline-block;background:#3b82f6;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:600">View Job</a>
    </div>
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0">
    <p style="color:#9ca3af;font-size:12px;text-align:center;margin:0">
      This email was sent regarding job: ${project.name}
    </p>
  </div>
</body></html>`.value;

  return sendViaResend(tradeEmail, subject, html);
}
