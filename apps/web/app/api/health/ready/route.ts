import { makeHealthResponse } from '@allrice/contracts';
import { singleCompanyAccountGuest } from '@allrice/contracts/account-guest-runtime';
import { verifySingleCompanyDatabase } from '@allrice/database/single-company';
import {
  pingDatabase,
  readServiceBuildIdentity,
  readDevMaintenance,
  readDevProducerLifecycle,
} from '@allrice/database';
import { releaseHeaders } from '../../../../lib/release-headers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  try {
    const singleCompany = singleCompanyAccountGuest();
    if (!singleCompany) await pingDatabase();
    const identity = await readServiceBuildIdentity('web');
    if (singleCompany) {
      if (process.platform !== 'linux' || identity?.version !== 2)
        throw Error('OPS_SINGLE_COMPANY_INSTALLATION_REQUIRED');
      await verifySingleCompanyDatabase(AbortSignal.timeout(5_000));
    }
    const maintenance = await readDevMaintenance();
    return Response.json(
      {
        ...makeHealthResponse('web', 'ready'),
        ...(identity ? { identity } : {}),
        ...(maintenance ? { maintenance } : {}),
        ...(maintenance
          ? { producerLifecycle: readDevProducerLifecycle('web') }
          : {}),
      },
      {
        headers: { ...releaseHeaders(), 'Cache-Control': 'no-store' },
      },
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown readiness error';
    return Response.json(makeHealthResponse('web', 'not_ready', message), {
      status: 503,
      headers: { ...releaseHeaders(), 'Cache-Control': 'no-store' },
    });
  }
}
