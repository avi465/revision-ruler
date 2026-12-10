import * as path from 'path';
import { Worker } from 'worker_threads';
import { WorkerRequest, WorkerResponse } from '../worker/blameWorker';
import { FileBlameResult } from './types';

interface PendingRequest {
  resolve: (value: FileBlameResult | null) => void;
  reject: (err: Error) => void;
}

/**
 * Lazy-spawned Worker Thread client that keeps all `git blame` execution,
 * porcelain parsing, and realtime Myers line diffing off the VS Code Extension Host thread.
 */
export class BlameWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private disposed = false;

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
    for (const p of this.pending.values()) {
      p.reject(new Error('Worker disposed'));
    }
    this.pending.clear();
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      await w.terminate();
    }
  }

  private getOrCreateWorker(): Worker {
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
    });

    worker.on('error', (err) => {
      for (const p of this.pending.values()) {
        p.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.pending.clear();
      this.worker = null;
    });

    worker.on('exit', () => {
      for (const p of this.pending.values()) {
        p.reject(new Error('Blame worker exited unexpectedly'));
      }
      this.pending.clear();
      this.worker = null;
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
}
