// hindsight-errors.mjs — lỗi HTTP dùng chung cho reader/writer Hindsight.

export class HindsightError extends Error {
  constructor(message, { status = null, bank = null, url = null, cause = null } = {}) {
    super(message);
    this.name = "HindsightError";
    this.status = status;
    this.bank = bank;
    this.url = url;
    if (cause) this.cause = cause;
  }
}

export class BankNotFoundError extends HindsightError {
  constructor(bank, { url = null } = {}) {
    super(`Bank '${bank}' not found`, { status: 404, bank, url });
    this.name = "BankNotFoundError";
  }
}
