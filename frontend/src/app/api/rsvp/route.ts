import { NextRequest, NextResponse } from 'next/server';
import nodemailer from 'nodemailer';

/** Private date-invite page (public/gU3RVifN4T1RfP60): emails the owner when she says yes. */
const PAGE_KEY = 'gU3RVifN4T1RfP60';
const NOTIFY_TO = 'damithdshehan@gmail.com';

/** Anyone can call this route, so cap how many emails it sends per day. */
const DAILY_LIMIT = 10;
let windowStart = Date.now();
let sentInWindow = 0;

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  if (body?.k !== PAGE_KEY) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  if (Date.now() - windowStart > 864e5) { windowStart = Date.now(); sentInWindow = 0; }
  if (sentInWindow >= DAILY_LIMIT) return NextResponse.json({ error: 'Limit reached' }, { status: 429 });

  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
    return NextResponse.json({ error: 'Email is not configured' }, { status: 500 });
  }

  const tries = Math.max(0, Math.min(999, parseInt(body?.tries, 10) || 0));
  const when = new Date().toLocaleString('en-GB', {
    timeZone: 'Asia/Colombo', weekday: 'long', day: 'numeric', month: 'long',
    hour: 'numeric', minute: '2-digit', hour12: true,
  });
  const noLine = tries === 0
    ? 'She said yes straight away, without even trying the No button.'
    : `She tried to press No ${tries} time${tries === 1 ? '' : 's'} before saying yes.`;

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
  });

  sentInWindow++;
  await transporter.sendMail({
    from: `"Date invite" <${process.env.GMAIL_USER}>`,
    to: NOTIFY_TO,
    subject: 'බෝලේ said YES! ❤️',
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

  return NextResponse.json({ ok: true });
}
