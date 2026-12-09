import { Body, Controller, HttpCode, HttpException, NotFoundException, Post } from '@nestjs/common';
import * as nodemailer from 'nodemailer';

/**
 * Private date-invite page (frontend/public/gU3RVifN4T1RfP60): emails the owner when she says yes.
 * Lives in the backend because only the backend container gets the mail credentials.
 */
const PAGE_KEY = 'gU3RVifN4T1RfP60';
const NOTIFY_TO = 'damithdshehan@gmail.com';

/** Anyone can call this route, so cap how many emails it sends per day. */
const DAILY_LIMIT = 10;
let windowStart = Date.now();
let sentInWindow = 0;

@Controller('rsvp')
export class RsvpController {
  @Post()
  @HttpCode(200)
  async yes(@Body() body: any) {
    if (body?.k !== PAGE_KEY) throw new NotFoundException();

    if (Date.now() - windowStart > 864e5) { windowStart = Date.now(); sentInWindow = 0; }
    if (sentInWindow >= DAILY_LIMIT) throw new HttpException('Limit reached', 429);

    // Same credentials the billing notifications use
    const user = process.env.GMAIL_USER || process.env.SMTP_USER;
    const pass = process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS;
    if (!user || !pass) throw new HttpException('Email is not configured', 500);

    const tries = Math.max(0, Math.min(999, parseInt(body?.tries, 10) || 0));
    const when = new Date().toLocaleString('en-GB', {
      timeZone: 'Asia/Colombo', weekday: 'long', day: 'numeric', month: 'long',
      hour: 'numeric', minute: '2-digit', hour12: true,
    });
    const noLine = tries === 0
      ? 'She said yes straight away, without even trying the No button.'
      : `She tried to press No ${tries} time${tries === 1 ? '' : 's'} before saying yes.`;

    sentInWindow++;
    await nodemailer.createTransport({ service: 'gmail', auth: { user, pass } }).sendMail({
      from: `"Date invite" <${user}>`,
      to: NOTIFY_TO,
      subject: 'බෝලේ said YES! ❤️',
      // Keeps the email agent from ever processing this if it lands in a mailbox it reads
      headers: { 'X-KadeHub-Agent': 'internal' },
      text: `බෝලේ said yes to your date!\n\nShe said yes on ${when}.\n${noLine}\n\nThe plan: Friday, 11 December, pick her up at 2:00 pm, then Fire Beach.`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;border-radius:16px;overflow:hidden;background:#fff3e6;">
          <div style="background:linear-gradient(135deg,#e8335d,#ff5a36);padding:28px 32px;">
            <h1 style="color:#fff;margin:0;font-size:26px;">බෝලේ said YES! ❤️</h1>
          </div>
          <div style="padding:24px 32px;color:#2a1220;font-size:16px;line-height:1.6;">
            <p style="margin:0 0 12px;">She said yes on <b>${when}</b>.</p>
            <p style="margin:0 0 20px;">${noLine}</p>
            <p style="margin:0;padding:14px 16px;background:#fff;border:2px dashed #f0b8a6;border-radius:12px;">
              <b>Friday, 11 December</b><br>Pick her up at <b>2:00 pm</b><br>Fire Beach
            </p>
          </div>
        </div>
      `,
    });

    return { ok: true };
  }
}
