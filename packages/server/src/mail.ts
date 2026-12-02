import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { Config } from './config.ts';

export type Email = { to: string; subject: string; text: string };

export interface Mailer {
  send(email: Email): Promise<void>;
}

/** Development: print the email instead of sending it. */
export class ConsoleMailer implements Mailer {
  async send(email: Email): Promise<void> {
    console.log(`\n── email to ${email.to} ──\nSubject: ${email.subject}\n\n${email.text}\n──\n`);
  }
}

export class SesMailer implements Mailer {
  private readonly client: SESv2Client;
  private readonly from: string;

  constructor(cfg: Config['mail']) {
    this.client = new SESv2Client({ region: cfg.sesRegion });
    this.from = cfg.from;
  }

  async send(email: Email): Promise<void> {
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [email.to] },
        Content: {
          Simple: {
            Subject: { Data: email.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: email.text, Charset: 'UTF-8' } },
          },
        },
      }),
    );
  }
}

export function createMailer(cfg: Config['mail']): Mailer {
  return cfg.driver === 'ses' ? new SesMailer(cfg) : new ConsoleMailer();
}
