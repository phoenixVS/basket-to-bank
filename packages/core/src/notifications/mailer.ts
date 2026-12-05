import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Stable id: lets the provider (and the recipient's client) de-duplicate at-least-once sends. */
  messageId: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

/** SMTP delivery. Locally this points at Mailpit; in production at an email provider (SES, Postmark...). */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly from: string;

  constructor(opts: { host: string; port: number; from: string; secure?: boolean; user?: string; pass?: string }) {
    this.from = opts.from;
    this.transport = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure ?? false,
      ...(opts.user ? { auth: { user: opts.user, pass: opts.pass ?? '' } } : {}),
      connectionTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  async send(message: EmailMessage): Promise<void> {
    await this.transport.sendMail({ from: this.from, ...message });
  }
}

/** Wraps a mailer and fails a configurable share of sends, to demonstrate retries locally. */
export class FaultInjectingMailer implements Mailer {
  private readonly inner: Mailer;
  private readonly failureRate: number;

  constructor(inner: Mailer, failureRate: number) {
    this.inner = inner;
    this.failureRate = failureRate;
  }

  async send(message: EmailMessage): Promise<void> {
    if (Math.random() < this.failureRate) throw new Error('Simulated email provider failure (EMAIL_FAILURE_RATE)');
    await this.inner.send(message);
  }
}
