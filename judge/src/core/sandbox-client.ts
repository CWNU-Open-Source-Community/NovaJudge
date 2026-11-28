export interface SandboxRunResult {
  status: string;
  exitStatus: number;
  time: number;
  runTime?: number;
  memory: number;
  error?: string;
  files?: Record<string, string>;
  fileIds?: Record<string, string>;
  fileError?: { name?: string; type?: string; message?: string }[];
}

export interface GoJudgeClientOptions {
  judgeUrl: string;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}

export class GoJudgeClient {
  readonly baseUrl: string;
  private readonly request: typeof fetch;
  private readonly configuredTimeoutMs?: number;

  constructor(options: GoJudgeClientOptions) {
    this.baseUrl = options.judgeUrl.replace(/\/+$/, "");
    this.request = options.fetch ?? fetch;
    this.configuredTimeoutMs = options.requestTimeoutMs;
  }

  private resolveTimeoutMs(payload: unknown, communicationTimeoutMs?: number): number {
    const envTimeout = Number(process.env.GO_JUDGE_REQUEST_TIMEOUT_MS);
    const configuredTimeout = this.configuredTimeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? Math.floor(envTimeout) : 0);

    const commands = Array.isArray((payload as { cmd?: unknown })?.cmd)
      ? ((payload as { cmd: unknown[] }).cmd)
      : [];
    const maxRunTimeMs = commands.reduce((max: number, command: unknown) => {
      if (!command || typeof command !== "object") return max;
      const limits = command as { cpuLimit?: unknown; clockLimit?: unknown };
      const clockLimit = Number(limits.clockLimit);
      const runLimit = Number.isFinite(clockLimit) && clockLimit > 0
        ? clockLimit
        : Number(limits.cpuLimit);
      return Number.isFinite(runLimit) && runLimit > 0
        ? Math.max(max, runLimit / 1_000_000)
        : max;
    }, 0);

    // HTTP transport must outlive the sandbox watchdog, even with a short override.
    return Math.max(
      Math.ceil(maxRunTimeMs) + 60_000,
      communicationTimeoutMs ?? 0,
      configuredTimeout,
    );
  }

  async run(payload: unknown, communicationTimeoutMs?: number): Promise<SandboxRunResult[]> {
    const timeoutMs = this.resolveTimeoutMs(payload, communicationTimeoutMs);
    let response: Response;
    try {
      response = await this.request(`${this.baseUrl}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(`Judge server request timed out after ${timeoutMs} ms.`);
      }
      throw error;
    }
    if (!response.ok) {
      throw new Error(`Judge Server Error: ${response.statusText}`);
    }
    return (await response.json()) as SandboxRunResult[];
  }

  async uploadFile(binary: Buffer, filename: string): Promise<string> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(binary)]), filename);
    const response = await this.request(`${this.baseUrl}/file`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Failed to upload compiled ${filename}: ${response.statusText}`);
    }
    const fileId: unknown = await response.json();
    if (typeof fileId !== "string" || !fileId) {
      throw new Error(`Invalid compiled ${filename} file ID.`);
    }
    return fileId;
  }

  async downloadFile(fileId: string, label = "file"): Promise<Buffer> {
    const response = await this.request(`${this.baseUrl}/file/${encodeURIComponent(fileId)}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Failed to download compiled ${label}: ${response.statusText}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async deleteFile(fileId: string): Promise<void> {
    try {
      const response = await this.request(`${this.baseUrl}/file/${encodeURIComponent(fileId)}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok && response.status !== 404) {
        console.warn(`Failed to delete file ${fileId}: ${response.statusText}`);
      }
    } catch (error) {
      console.warn(`Failed to delete file ${fileId}`, error);
    }
  }

  async getVersion(): Promise<{ online: boolean; version: string }> {
    try {
      const response = await this.request(`${this.baseUrl}/version`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return { online: false, version: "N/A" };
      const data = (await response.json()) as { version?: string; buildVersion?: string };
      return {
        online: true,
        version: data.version || data.buildVersion || "unknown",
      };
    } catch {
      return { online: false, version: "N/A" };
    }
  }
}
