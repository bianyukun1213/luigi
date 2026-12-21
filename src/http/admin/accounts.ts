import type { LossWindow, SiloIdentity } from '../../extension/interface.ts';
import type { DeliveryState } from '../../repository/interface.ts';

/** One silo account as the admin JSON API exposes it. */
export interface AdminAccountView {
  readonly id: string;
  readonly extensionId: string;
  readonly extensionName?: string;
  readonly identity: SiloIdentity;
  readonly lastPolledAt?: Date;
  readonly lastDeliveryAt?: Date;
  readonly lastDeliveryState?: DeliveryState;
  readonly nextPollAt?: Date;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: Date;
  readonly disabledReason?: string;
  readonly credentialError?: string;
  readonly lossWindows?: readonly LossWindow[];
  readonly createdAt: Date;
  readonly connected: boolean;
}
