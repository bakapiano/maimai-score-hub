import type {
  DxnetClaimFlow,
  DxnetRoutingControl,
  PatchDxnetRoutingControlBody,
} from '@maimai-score-hub/shared';
import { ConflictException, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';

import { isPgUniqueViolation, PgService } from '../../../common/pg/pg.service';
import {
  dxnetRoutingControl,
  type DxnetRoutingControlRow,
} from '../../../common/pg/schema';

const DEFAULT_CONTROL: DxnetRoutingControl = {
  epoch: 0,
  botAllowlist: null,
  enabledClaimFlows: ['manual_update', 'qr_identity'],
  claimCanaryByFlow: {
    manual_update: null,
  },
};

@Injectable()
export class DxnetRoutingControlService {
  constructor(private readonly pg: PgService) {}

  async get(): Promise<DxnetRoutingControl> {
    const [row] = await this.pg.db
      .select()
      .from(dxnetRoutingControl)
      .where(eq(dxnetRoutingControl.key, 'singleton'))
      .limit(1);
    return row ? this.toView(row) : this.toView(DEFAULT_CONTROL);
  }

  async patch(
    body: PatchDxnetRoutingControlBody,
  ): Promise<DxnetRoutingControl> {
    const [current] = await this.pg.db
      .select()
      .from(dxnetRoutingControl)
      .where(eq(dxnetRoutingControl.key, 'singleton'))
      .limit(1);

    if (!current) {
      if (body.expectedEpoch !== 0) {
        throw this.conflict();
      }
      try {
        const [created] = await this.pg.db
          .insert(dxnetRoutingControl)
          .values({
            key: 'singleton',
            ...this.createValues(body),
            epoch: 1,
          })
          .returning();
        return this.toView(created);
      } catch (error) {
        if (isPgUniqueViolation(error)) {
          throw this.conflict();
        }
        throw error;
      }
    }

    const patchSet: Partial<typeof dxnetRoutingControl.$inferInsert> = {};
    if (body.botAllowlist !== undefined) {
      patchSet.botAllowlist = uniqueOrNull(body.botAllowlist);
    }
    if (body.enabledClaimFlows !== undefined) {
      patchSet.enabledClaimFlows = unique(body.enabledClaimFlows);
    } else if (
      current.epoch === 0 &&
      (!current.enabledClaimFlows || current.enabledClaimFlows.length === 0)
    ) {
      patchSet.enabledClaimFlows = [...DEFAULT_CONTROL.enabledClaimFlows];
    }
    if (body.claimCanaryByFlow?.manual_update !== undefined) {
      patchSet.claimCanaryByFlow = {
        ...current.claimCanaryByFlow,
        manual_update: uniqueOrNull(body.claimCanaryByFlow.manual_update),
      };
    }

    const [updated] = await this.pg.db
      .update(dxnetRoutingControl)
      .set({
        ...patchSet,
        epoch: sql`${dxnetRoutingControl.epoch} + 1`,
      })
      .where(
        and(
          eq(dxnetRoutingControl.key, 'singleton'),
          eq(dxnetRoutingControl.epoch, body.expectedEpoch),
        ),
      )
      .returning();

    if (!updated) {
      throw this.conflict();
    }
    return this.toView(updated);
  }

  isClaimFlowEnabled(
    control: DxnetRoutingControl,
    flow: DxnetClaimFlow | null,
    friendCode: string | null,
  ): boolean {
    if (!flow || !control.enabledClaimFlows.includes(flow)) {
      return false;
    }
    if (flow === 'qr_identity') {
      return true;
    }
    const canary = control.claimCanaryByFlow[flow];
    return canary === null || canary === undefined
      ? true
      : !!friendCode && canary.includes(friendCode);
  }

  isBotAllowed(control: DxnetRoutingControl, botFriendCode: string): boolean {
    return (
      control.botAllowlist === null ||
      control.botAllowlist.includes(botFriendCode)
    );
  }

  private createValues(body: PatchDxnetRoutingControlBody) {
    return {
      botAllowlist:
        body.botAllowlist === undefined
          ? DEFAULT_CONTROL.botAllowlist
          : uniqueOrNull(body.botAllowlist),
      enabledClaimFlows:
        body.enabledClaimFlows === undefined
          ? [...DEFAULT_CONTROL.enabledClaimFlows]
          : unique(body.enabledClaimFlows),
      claimCanaryByFlow: {
        ...DEFAULT_CONTROL.claimCanaryByFlow,
        ...(body.claimCanaryByFlow?.manual_update !== undefined
          ? {
              manual_update: uniqueOrNull(body.claimCanaryByFlow.manual_update),
            }
          : {}),
      },
    };
  }

  private toView(row: Partial<DxnetRoutingControlRow>): DxnetRoutingControl {
    const epoch = row.epoch ?? 0;
    const rawFlows =
      epoch === 0 &&
      (!row.enabledClaimFlows || row.enabledClaimFlows.length === 0)
        ? DEFAULT_CONTROL.enabledClaimFlows
        : (row.enabledClaimFlows ?? DEFAULT_CONTROL.enabledClaimFlows);
    return {
      epoch,
      botAllowlist: row.botAllowlist ? [...row.botAllowlist] : null,
      enabledClaimFlows: rawFlows.filter(isClaimFlow),
      claimCanaryByFlow: {
        manual_update: row.claimCanaryByFlow?.manual_update ?? null,
      },
    };
  }

  private conflict(): ConflictException {
    return new ConflictException({ code: 'routing_control_conflict' });
  }
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function uniqueOrNull<T>(values: T[] | null): T[] | null {
  return values === null ? null : unique(values);
}

function isClaimFlow(value: string): value is DxnetClaimFlow {
  return value === 'manual_update' || value === 'qr_identity';
}
