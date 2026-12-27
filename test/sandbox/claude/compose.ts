import { Effect } from "effect";
import { boxExecutorLayer } from "../../../src/sandbox/ai/box-executor.ts";
import { claudeAdapter } from "../../../src/sandbox/claude/adapter.ts";
import {
  claudeFailure,
  type RunFacts,
  settleOutcome,
} from "../../../src/sandbox/claude/outcome.ts";
import { socketBrokerHostLayer } from "../../../src/sandbox/claude/broker-host.ts";
import { localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import type { StreamState } from "../../../src/sandbox/claude/stream.ts";

/*
 * claude as the executor runs it since M4-2a: the box executor with claude's adapter, and
 * its outcome over both halves. The tests written before the split hold them to what the
 * one claude executor did.
 */

type BoxOptions = Parameters<typeof boxExecutorLayer>[0];

/** A second search that finds nothing: gitleaks has tests of its own. */
const findsNothing: BoxOptions["findsSecrets"] = () => Effect.succeed(false);

export const claudeExecutorLayer = (
  options: Parameters<typeof claudeAdapter>[0] &
    Omit<BoxOptions, "adapters" | "findsSecrets"> & {
      readonly others?: BoxOptions["adapters"];
      readonly findsSecrets?: BoxOptions["findsSecrets"];
    },
) =>
  boxExecutorLayer({
    findsSecrets: findsNothing,
    ...options,
    adapters: [claudeAdapter(options), ...(options.others ?? [])],
  });

type BrokerOptions = Parameters<typeof socketBrokerHostLayer>[0];

/** The broker host with claude's login from `tokenFile`; it opens no session of the adapter. */
export const claudeBrokerHostLayer = ({
  tokenFile,
  others = [],
  ...options
}: Omit<BrokerOptions, "adapters"> & {
  readonly tokenFile: string;
  readonly others?: BrokerOptions["adapters"];
}) =>
  socketBrokerHostLayer({
    ...options,
    adapters: [
      claudeAdapter({
        claude: "/unused",
        mounts: [],
        tools: [],
        maxTurns: 1,
        homeRoot: "/unused",
        homeFs: localHomeFs,
        tokenFile,
      }),
      ...others,
    ],
  });

export type ClaudeFacts = RunFacts & { readonly stream: StreamState };

export const classifyOutcome = ({ stream, ...facts }: ClaudeFacts) =>
  settleOutcome(facts, (exit) => claudeFailure(exit, stream));
