import type {
  JudgeClaimRequest,
  JudgeFailRequest,
  JudgeFailResponse,
  JudgeHeartbeatRequest,
  JudgeHeartbeatResponse,
  JudgeJobManifest,
  JudgeProgressRequest,
  JudgeProgressResponse,
  JudgeRegisterRequest,
  JudgeRegisterResponse,
  JudgeResultRequest,
  JudgeResultResponse,
} from "../protocol/index.js";
import type { BundleDownloadResult } from "./bundle-cache.js";

export class ControlPlaneHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ControlPlaneHttpError";
  }
}

export class ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly request: typeof fetch;
  private nodeToken: string;

  constructor(options: { baseUrl: string; nodeToken?: string; fetch?: typeof fetch }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.nodeToken = options.nodeToken ?? "";
    this.request = options.fetch ?? fetch;
  }

  setNodeToken(token: string) {
    this.nodeToken = token;
  }

  private authHeaders(token = this.nodeToken): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  private async readErrorMessage(response: Response): Promise<string> {
    try {
      const text = await response.text();
      if (!text) return response.statusText || `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: string; reason?: string };
        return parsed.error || parsed.reason || text.slice(0, 300);
      } catch {
        return text.slice(0, 300);
      }
    } catch {
      return response.statusText || `HTTP ${response.status}`;
    }
  }

  async register(joinToken: string, body: JudgeRegisterRequest): Promise<JudgeRegisterResponse> {
    const response = await this.request(`${this.baseUrl}/api/judge/v1/register`, {
      method: "POST",
      headers: this.authHeaders(joinToken),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeRegisterResponse;
  }

  async heartbeat(body: JudgeHeartbeatRequest): Promise<JudgeHeartbeatResponse> {
    const response = await this.request(`${this.baseUrl}/api/judge/v1/heartbeat`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeHeartbeatResponse;
  }

  async claim(
    body: JudgeClaimRequest,
    signal?: AbortSignal,
  ): Promise<JudgeJobManifest | null> {
    const waitMs = body.waitMs ?? 20_000;
    const timeoutSignal = AbortSignal.timeout(waitMs + 15_000);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.request(`${this.baseUrl}/api/judge/v1/jobs/claim`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    if (response.status === 204) return null;
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeJobManifest;
  }

  async reportProgress(
    jobId: string,
    body: JudgeProgressRequest,
  ): Promise<JudgeProgressResponse> {
    const response = await this.request(
      `${this.baseUrl}/api/judge/v1/jobs/${encodeURIComponent(jobId)}/progress`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeProgressResponse;
  }

  async reportResult(
    jobId: string,
    body: JudgeResultRequest,
  ): Promise<JudgeResultResponse> {
    const response = await this.request(
      `${this.baseUrl}/api/judge/v1/jobs/${encodeURIComponent(jobId)}/result`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeResultResponse;
  }

  async reportFail(
    jobId: string,
    body: JudgeFailRequest,
  ): Promise<JudgeFailResponse> {
    const response = await this.request(
      `${this.baseUrl}/api/judge/v1/jobs/${encodeURIComponent(jobId)}/fail`,
      {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }
    return (await response.json()) as JudgeFailResponse;
  }

  async downloadBundle(problemId: number, version: string): Promise<BundleDownloadResult> {
    const url = `${this.baseUrl}/api/judge/v1/problems/${problemId}/bundle?version=${encodeURIComponent(version)}`;
    // Manual redirect handling guarantees we never forward node Bearer tokens to third-party S3/MinIO URLs.
    const response = await this.request(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.nodeToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      const expectedSha256 = response.headers.get("x-content-sha256") ?? undefined;
      if (!location) {
        throw new ControlPlaneHttpError(response.status, "Bundle redirect missing Location header.");
      }
      const targetUrl = new URL(location, this.baseUrl).toString();
      const targetResponse = await this.request(targetUrl, {
        method: "GET",
        signal: AbortSignal.timeout(120_000),
      });
      if (!targetResponse.ok) {
        throw new ControlPlaneHttpError(
          targetResponse.status,
          `Failed to download redirected problem bundle: ${targetResponse.statusText}`,
        );
      }
      return {
        buffer: Buffer.from(await targetResponse.arrayBuffer()),
        expectedSha256: expectedSha256 ?? targetResponse.headers.get("x-content-sha256") ?? undefined,
      };
    }

    if (!response.ok) {
      throw new ControlPlaneHttpError(response.status, await this.readErrorMessage(response));
    }

    return {
      buffer: Buffer.from(await response.arrayBuffer()),
      expectedSha256: response.headers.get("x-content-sha256") ?? undefined,
    };
  }
}
