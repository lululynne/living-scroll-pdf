export type LoginCodeMessage = {
  to: string;
  code: string;
};

export interface EmailSender {
  sendLoginCode(message: LoginCodeMessage): Promise<void>;
}

/** Uses Cloudflare's send_email binding once a verified sender is configured. */
export class CloudflareEmailSender implements EmailSender {
  constructor(private readonly binding: SendEmail | undefined, private readonly from: string) {}

  async sendLoginCode(message: LoginCodeMessage): Promise<void> {
    if (!this.binding) throw new Error("EMAIL_SENDER binding is not configured");
    await this.binding.send({
      from: this.from,
      to: message.to,
      subject: "Living Scroll 登录验证码",
      text: `你的 Living Scroll 登录验证码是 ${message.code}。验证码 10 分钟内有效。`,
    });
  }
}

/** Test implementation. It deliberately keeps the code in memory only. */
export class FakeEmailSender implements EmailSender {
  readonly messages: LoginCodeMessage[] = [];

  async sendLoginCode(message: LoginCodeMessage): Promise<void> {
    this.messages.push(message);
  }
}
