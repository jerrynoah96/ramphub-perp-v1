"use client";

import type { Instruction } from "@solana/kit";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { explorerUrl } from "@/lib/config";
import { TxError, type Sent, type Stage } from "@/lib/send";

import { useSession } from "./providers";

const STAGE_TEXT: Record<Stage, string> = {
  checking: "Checking it will go through...",
  signing: "Confirm in your wallet.",
  confirming: "Waiting for the network...",
};

export interface ActionLabels {
  /** "Opening your protected trade" */
  pending: string;
  /** "Trade opened" */
  success: string;
  /** "Couldn't open the trade" */
  failure: string;
}

/**
 * Run a wallet action with status toasts at every stage. Returns the sent
 * transaction, or `null` when it failed or was cancelled (already shown).
 */
export function useAction() {
  const { send } = useSession();
  const [pending, setPending] = useState(false);
  const run = useCallback(
    async (build: () => Promise<Instruction[]>, labels: ActionLabels): Promise<Sent | null> => {
      if (!send) {
        toast.error("Connect a wallet first.");
        return null;
      }
      setPending(true);
      const id = toast.loading(labels.pending, { description: STAGE_TEXT.checking });
      try {
        const instructions = await build();
        const sent = await send(instructions, (stage) =>
          toast.loading(labels.pending, { id, description: STAGE_TEXT[stage] }),
        );
        toast.success(labels.success, {
          id,
          description: "Confirmed on chain.",
          duration: 8_000,
          action: {
            label: "View",
            onClick: () => window.open(explorerUrl("tx", sent.signature), "_blank", "noreferrer"),
          },
        });
        return sent;
      } catch (error) {
        if (error instanceof TxError && error.kind === "rejected") {
          toast.message("Cancelled", { id, description: "Nothing was sent." });
        } else {
          toast.error(labels.failure, {
            id,
            description: error instanceof Error ? error.message : String(error),
            duration: 12_000,
          });
        }
        return null;
      } finally {
        setPending(false);
      }
    },
    [send],
  );
  return { run, pending };
}
