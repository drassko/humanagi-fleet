// A local TCP proxy between a simulated robot and its target, so a test can
// black-hole the link: nothing passes in either direction and nothing is
// closed, as on a stalled network.
import { createConnection, createServer, type Server, type Socket } from "node:net";

export class BlackholeProxy {
  private server: Server | undefined;
  private pairs = new Set<[Socket, Socket]>();
  private blackholedUntil = 0;
  private waiting: Socket[] = [];
  private sockets = new Set<Socket>();

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {}

  async listen(): Promise<number> {
    const server = createServer((client) => this.accept(client));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("proxy has no port");
    return address.port;
  }

  get blackholed(): boolean {
    return Date.now() < this.blackholedUntil;
  }

  /** Stops all traffic for `ms`, in both directions, without closing anything. */
  blackhole(ms: number): void {
    this.blackholedUntil = Date.now() + ms;
    for (const [a, b] of this.pairs) {
      a.pause();
      b.pause();
    }
    setTimeout(() => this.release(), ms).unref();
  }

  private release(): void {
    if (this.blackholed) return;
    for (const [a, b] of this.pairs) {
      a.resume();
      b.resume();
    }
    const waiting = this.waiting;
    this.waiting = [];
    for (const client of waiting) if (!client.destroyed) this.connect(client);
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
  }

  private accept(client: Socket): void {
    this.track(client);
    client.on("error", () => client.destroy());
    if (this.blackholed) {
      client.pause();
      this.waiting.push(client);
      return;
    }
    this.connect(client);
  }

  private connect(client: Socket): void {
    const upstream = createConnection({ host: this.targetHost, port: this.targetPort });
    this.track(upstream);
    const pair: [Socket, Socket] = [client, upstream];
    this.pairs.add(pair);
    upstream.on("error", () => upstream.destroy());
    const close = (): void => {
      this.pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on("close", close);
    upstream.on("close", close);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.pairs.clear();
    this.waiting = [];
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
