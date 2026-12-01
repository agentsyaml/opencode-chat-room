import http from "node:http";

export interface CenterRequest {
  method?: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

export type CenterResult = [status: number, payload: unknown];

export interface Center {
  url: string;
  requests: CenterRequest[];
  close(): Promise<void>;
}

export async function startCenter(
  handler: (request: CenterRequest) => CenterResult | undefined | Promise<CenterResult | undefined>,
): Promise<Center> {
  const requests: CenterRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url ?? "", "http://localhost");
    const entry: CenterRequest = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined,
    };
    requests.push(entry);
    let status = 404;
    let payload: unknown = { error: "not found" };
    try {
      const result = await handler(entry);
      if (result) {
        status = result[0];
        payload = result[1];
      }
    } catch (error) {
      status = 500;
      payload = { error: error instanceof Error ? error.message : String(error) };
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

export function roomPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "r1",
    name: "dev",
    ownerId: "alex@host",
    createdAt: 1,
    kind: "group",
    participants: [{ id: "alex@host", name: "alex@host" }],
    messages: [],
    ...overrides,
  };
}

export function requestBody(request: CenterRequest): Record<string, unknown> {
  return request.body ?? {};
}
