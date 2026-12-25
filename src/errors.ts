/** SDK 自己抛出的错误。code 是固定的，界面可以按它换成自己的文字。 */
export class EonDeedError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EonDeedError";
    this.code = code;
  }
}

/** 传进来的参数不对。交易还没有签，更没有发出去。 */
export function invalid(message: string): EonDeedError {
  return new EonDeedError("invalid_argument", message);
}
