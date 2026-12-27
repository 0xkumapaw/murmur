// One paced queue per RPC endpoint, shared by everything that talks to it, so a multi-wallet run stays under the
// provider's rate limit instead of failing halfway through.
import { http, type HttpTransport } from "viem";

const envRps = Number(process.env.RPC_MAX_RPS);
/** Requests per second to one endpoint. 20 fits Alchemy's free tier; raise RPC_MAX_RPS on a paid plan. */
const MAX_RPS = envRps > 0 ? envRps : 20;
const RATE_LIMIT_RETRIES = 8;
const OTHER_RETRIES = 2;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Signed transactions jump the queue; polling for confirmations waits behind everything else. */
const priorityOf = (method: string) =>
  method === "eth_sendRawTransaction" ? 0 : method === "eth_getTransactionReceipt" || method === "eth_blockNumber" ? 2 : 1;

export class Lane {
  private queues: (() => void)[][] = [[], [], []];
  private nextAt = 0;
  private running = false;
  constructor(private maxRps: number) {}

  slot(priority: number): Promise<void> {
    return new Promise((resolve) => {
      this.queues[priority].push(resolve);
      if (!this.running) void this.run();
    });
  }
  /** The endpoint said "too many requests": hold everything, not just the request that was refused. */
  pause(ms: number) {
    this.nextAt = Math.max(this.nextAt, Date.now() + ms);
  }
  private async run() {
    this.running = true;
    while (this.queues.some((q) => q.length)) {
      const wait = this.nextAt - Date.now();
      if (wait > 0) {
        await sleep(wait);
        continue; // a pause may have been added meanwhile
      }
      this.nextAt = Math.max(this.nextAt, Date.now() - 100) + 1000 / this.maxRps; // timers are coarse; catch up at most 100ms
      this.queues.find((q) => q.length)!.shift()!();
    }
    this.running = false;
  }
}
const lanes = new Map<string, Lane>();
export function laneFor(url: string, maxRps = MAX_RPS): Lane {
  let lane = lanes.get(url);
  if (!lane) lanes.set(url, (lane = new Lane(maxRps)));
  return lane;
}

const isRateLimit = (e: any) => e?.status === 429 || e?.code === 429 || e?.code === -32005;
const isTransient = (e: any) =>
  e?.name === "TimeoutError" || e?.code === -32603 || (e?.name === "HttpRequestError" && (!e.status || e.status === 408 || e.status >= 500));

/** Like viem's http(), but paced. The timeout covers only the request itself, not the time spent queueing. */
export function pacedHttp(url: string): HttpTransport {
  const queue = laneFor(url);
  const base = http(url, { timeout: 20_000, retryCount: 0 });
  return ((params: Parameters<HttpTransport>[0]) => {
    const transport = base({ ...params, retryCount: 0 });
    const request = async (args: any) => {
      for (let limited = 0, failed = 0; ; ) {
        await queue.slot(priorityOf(args.method));
        try {
          return await transport.request(args);
        } catch (e) {
          if (isRateLimit(e) && limited++ < RATE_LIMIT_RETRIES) queue.pause(Math.min(500 * 2 ** (limited - 1), 5000));
          else if (isTransient(e) && failed++ < OTHER_RETRIES) await sleep(200 * failed);
          else throw e;
        }
      }
    };
    return { ...transport, request };
  }) as HttpTransport;
}
