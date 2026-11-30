import {
  commandEmployeeBrandMedia,
  readEmployeeBrandMedia,
} from '../../../../../../../../lib/d-entry/employee-brand-media-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = readEmployeeBrandMedia;
export const POST = commandEmployeeBrandMedia;
