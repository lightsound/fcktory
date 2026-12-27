import { NodeHttpServer } from "@effect/platform-node";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { createServer } from "node:http";
import { bellsLayer } from "../store/events.ts";
import { layer as storeLayer } from "../store/sql.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "./server.ts";

/**
 * The factory's HTTP server on Node: `FactoryApi` over one database file.
 * It also provides `HttpServer`, whose `address` is where it listens.
 */
export const serveLayer = (options: {
  readonly filename: string;
  readonly host: string;
  readonly port: number;
  readonly ownerToken: string;
}) =>
  HttpRouter.serve(factoryApiLayer(options.ownerToken), {
    routerConfig: FACTORY_ROUTER_CONFIG,
  }).pipe(
    Layer.provide(Layer.merge(storeLayer(options.filename), bellsLayer)),
    Layer.provideMerge(
      NodeHttpServer.layer(() => createServer(), { host: options.host, port: options.port }),
    ),
  );
