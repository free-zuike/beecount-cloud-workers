/** 对齐 Python ValueError 语义的业务校验错误，供路由区分 4xx 业务错误与未预期异常 500。 */
export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValueError';
  }
}
