import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "../rpc-ui.ts";
import type { ParkedUiRequestSummary } from "./protocol.ts";

export interface ParkedUiEntry {
  request: RpcExtensionUIRequest;
  claimedByClientId?: string;
  parkedAt: number;
}

export type ClaimResult =
  | { granted: true; request: RpcExtensionUIRequest }
  | { granted: false; reason: "not_found" | "already_claimed"; claimedByClientId?: string };

/**
 * Single-owner broker for interactive `extension_ui_request` frames parked by
 * `omp-zshd`. Guarantees at most one client owns `/dev/tty` for any approval
 * prompt at a time, and automatically re-parks claims if that client detaches
 * or disconnects before responding.
 */
export class UiBroker {
  private readonly parked = new Map<string, ParkedUiEntry>();

  park(request: RpcExtensionUIRequest): ParkedUiEntry {
    const entry: ParkedUiEntry = {
      request,
      parkedAt: Date.now(),
    };
    this.parked.set(request.id, entry);
    return entry;
  }

  claim(requestId: string, clientId: string): ClaimResult {
    const entry = this.parked.get(requestId);
    if (!entry) {
      return { granted: false, reason: "not_found" };
    }
    if (entry.claimedByClientId && entry.claimedByClientId !== clientId) {
      return {
        granted: false,
        reason: "already_claimed",
        claimedByClientId: entry.claimedByClientId,
      };
    }
    entry.claimedByClientId = clientId;
    return { granted: true, request: entry.request };
  }

  release(requestId: string, clientId: string): RpcExtensionUIRequest | null {
    const entry = this.parked.get(requestId);
    if (!entry || entry.claimedByClientId !== clientId) {
      return null;
    }
    entry.claimedByClientId = undefined;
    return entry.request;
  }

  /**
   * Releases every request currently claimed by `clientId` (e.g. when that
   * client detaches with Alt-B or its pane closes) and returns them so the
   * daemon can re-broadcast `ui_request_parked` to remaining clients.
   */
  releaseAllForClient(clientId: string): RpcExtensionUIRequest[] {
    const released: RpcExtensionUIRequest[] = [];
    for (const entry of this.parked.values()) {
      if (entry.claimedByClientId === clientId) {
        entry.claimedByClientId = undefined;
        released.push(entry.request);
      }
    }
    return released;
  }

  resolve(
    requestId: string,
    clientId: string,
    response: RpcExtensionUIResponse,
  ): { ok: true; response: RpcExtensionUIResponse } | { ok: false; reason: string } {
    const entry = this.parked.get(requestId);
    if (!entry) {
      return { ok: false, reason: "UI request not found or already resolved" };
    }
    if (entry.claimedByClientId && entry.claimedByClientId !== clientId) {
      return { ok: false, reason: "UI request is claimed by another client" };
    }
    this.parked.delete(requestId);
    return {
      ok: true,
      response: { ...response, id: requestId } as RpcExtensionUIResponse,
    };
  }

  cancel(requestId: string): boolean {
    return this.parked.delete(requestId);
  }

  clearAll(): string[] {
    const ids = [...this.parked.keys()];
    this.parked.clear();
    return ids;
  }

  getPendingCount(): number {
    return this.parked.size;
  }

  getRequest(requestId: string): RpcExtensionUIRequest | undefined {
    return this.parked.get(requestId)?.request;
  }

  listRequests(): RpcExtensionUIRequest[] {
    return [...this.parked.values()].map((e) => e.request);
  }

  listSummaries(): ParkedUiRequestSummary[] {
    return [...this.parked.values()].map((e) => ({
      id: e.request.id,
      method: e.request.method,
      title: e.request.title,
      message: e.request.message,
      claimedByClientId: e.claimedByClientId,
      parkedAt: e.parkedAt,
    }));
  }
}
