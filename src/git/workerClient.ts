import * as path from 'path';
import { Worker } from 'worker_threads';
import { WorkerRequest, WorkerResponse } from '../worker/blameWorker';
import { FileBlameResult } from './types';

interface PendingRequest {
  resolve: (value: FileBlameResult | null) => void;
  reject: (err: Error) => void;
}

const DEFAULT_IDLE_TERMINATE_MS = 30_000;

/**
 * Lazy-spawned Worker Thread client with automatic idle termination.
 * - Spawns only on the first real blame request (zero startup RAM).
 * - Keeps the worker warm while editors are active or during a short idle cooldown.
 * - Terminates the worker after `idleTimeoutMs` with no active editors and no pending
 *   requests, reclaiming the V8 isolate memory.
 */
export class BlameWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private hasActiveEditors = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(private readonly idleTimeoutMs = DEFAULT_IDLE_TERMINATE_MS) {}

  public isRunning(): boolean {
    return this.worker !== null;
  }

  public setHasActiveEditors(active: boolean): void {
    this.hasActiveEditors = active;
    if (active) {
      this.clearIdleTimer();
    } else {
      this.scheduleIdleTerminate();
    }
  }

  public loadHeadBlame(
    filePath: string,
    currentText: string | undefined,
    ignoreWhitespace: boolean,
    forceRefresh = false
  ): Promise<FileBlameResult | null> {
    return this.sendRequest({
      type: 'loadHeadBlame',
      id: 0,
      filePath,
      currentText,
      ignoreWhitespace,
      forceRefresh,
    });
  }

  public loadViewportBlame(
    filePath: string,
    startLine: number,
    endLine: number,
    ignoreWhitespace: boolean
  ): Promise<FileBlameResult | null> {
    return this.sendRequest({
      type: 'loadViewportBlame',
      id: 0,
      filePath,
      startLine,
      endLine,
      ignoreWhitespace,
    });
  }

  public mapWorkingText(
    filePath: string,
    currentText: string,
    ignoreWhitespace: boolean
  ): Promise<FileBlameResult | null> {
    return this.sendRequest({
      type: 'mapWorkingText',
      id: 0,
      filePath,
      currentText,
      ignoreWhitespace,
    });
  }

  public cancelFile(filePath?: string): void {
    if (!this.worker || this.disposed) {
      return;
    }
    this.worker.postMessage({
      type: 'cancel',
      id: 0,
      filePath,
    } satisfies WorkerRequest);
  }

  public async invalidateFile(filePath?: string): Promise<void> {
    if (!this.worker) {
      return;
    }
    await this.sendRequest({
      type: 'invalidate',
      id: 0,
      filePath,
    });
  }

  public dispose(): void {
    void this.disposeAsync();
  }

  public async disposeAsync(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    await this.terminateWorker('Worker disposed');
  }

  private getOrCreateWorker(): Worker {
    this.clearIdleTimer();
    if (this.worker) {
      return this.worker;
    }

    const workerPath = path.join(__dirname, '..', 'worker', 'blameWorker.js');
    const worker = new Worker(workerPath);

    worker.on('message', (msg: WorkerResponse) => {
      const entry = this.pending.get(msg.id);
      if (!entry) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error));
      } else {
        entry.resolve(msg.result);
      }
      this.scheduleIdleTerminate();
    });

    worker.on('error', (err) => {
      for (const p of this.pending.values()) {
        p.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.pending.clear();
      if (this.worker === worker) {
        this.worker = null;
      }
      this.clearIdleTimer();
    });

    worker.on('exit', () => {
      for (const p of this.pending.values()) {
        p.reject(new Error('Blame worker exited unexpectedly'));
      }
      this.pending.clear();
      if (this.worker === worker) {
        this.worker = null;
      }
      this.clearIdleTimer();
    });

    this.worker = worker;
    return worker;
  }

  private sendRequest(msg: WorkerRequest): Promise<FileBlameResult | null> {
    if (this.disposed) {
      return Promise.resolve(null);
    }

    const id = this.nextId++;
    msg.id = id;
    const worker = this.getOrCreateWorker();

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(msg);
    });
  }

  private scheduleIdleTerminate(): void {
    if (
      this.disposed ||
      !this.worker ||
      this.hasActiveEditors ||
      this.pending.size > 0 ||
      this.idleTimeoutMs <= 0
    ) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (
        !this.disposed &&
        this.worker &&
        !this.hasActiveEditors &&
        this.pending.size === 0
      ) {
        void this.terminateWorker('Worker terminated after idle timeout');
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private async terminateWorker(reason: string): Promise<void> {
    for (const p of this.pending.values()) {
      p.reject(new Error(reason));
    }
    this.pending.clear();
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      await w.terminate();
    }
  }
}
