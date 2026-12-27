import { request as httpRequest } from "node:http";
import { Effect } from "effect";

/** A web Request sent over the Unix socket at `path`. */
export const overSocket = (path: string) => (request: Request) =>
  Effect.promise(async () => {
    const body = await request.text();
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: path,
          path: new URL(request.url).pathname,
          method: request.method,
          headers: Object.fromEntries(request.headers),
        },
        (res) => {
          const chunks: Array<Buffer> = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode ?? 500,
                headers: Object.entries(res.headers).flatMap(([key, value]) =>
                  typeof value === "string" ? [[key, value] as [string, string]] : [],
                ),
              }),
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  });
