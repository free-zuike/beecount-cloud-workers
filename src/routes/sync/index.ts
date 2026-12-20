/**
 * 同步路由入口：挂载 push 与 full/pull/ledgers 子路由。
 */
import { Hono } from 'hono';
import { pushRouter } from './push';
import { snapshotRouter } from './snapshot';
import type { Bindings, Variables } from './shared';

const syncRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();
syncRouter.route('/', pushRouter);
syncRouter.route('/', snapshotRouter);

export default syncRouter;
