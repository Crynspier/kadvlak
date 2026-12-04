import worker from '../../src/worker/index';
import type { WorkerEnv } from '../../src/worker/sync';

interface PagesFunctionContext {
  request: Request;
  env: WorkerEnv;
  waitUntil: (promise: Promise<unknown>) => void;
  passThroughOnException: () => void;
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  return worker.fetch(context.request, context.env, context as unknown as ExecutionContext);
}
