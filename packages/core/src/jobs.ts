import type { StorageAdapter } from './storage/adapter.js';
import type { JobRecord } from './types.js';

/**
 * Cola de jobs in-process serializada (FIFO). Una sola ejecución a la vez:
 * las escrituras SQLite van mejor serializadas y el embedding ya satura CPU.
 * El estado vive en la tabla `jobs`, así que sobrevive para consulta aunque
 * el resultado ya se haya entregado.
 */
export class JobQueue {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly storage: StorageAdapter) {}

  enqueue(
    type: string,
    payload: Record<string, unknown> | undefined,
    run: (report: (progress: number, stage: string) => void) => Promise<Record<string, unknown>>,
  ): JobRecord {
    const job = this.storage.createJob({ type, payload });
    this.tail = this.tail.then(async () => {
      this.storage.updateJob(job.id, { status: 'running', stage: 'iniciando' });
      try {
        const result = await run((progress, stage) => this.storage.updateJob(job.id, { progress, stage }));
        this.storage.updateJob(job.id, {
          status: 'done',
          progress: 1,
          stage: 'listo',
          result,
          finishedAt: new Date().toISOString(),
        });
      } catch (err) {
        this.storage.updateJob(job.id, {
          status: 'failed',
          error: (err as Error).message,
          finishedAt: new Date().toISOString(),
        });
      }
    });
    return job;
  }

  /** Espera a que se vacíe la cola (tests / cierre ordenado). */
  async drain(): Promise<void> {
    await this.tail;
  }
}
