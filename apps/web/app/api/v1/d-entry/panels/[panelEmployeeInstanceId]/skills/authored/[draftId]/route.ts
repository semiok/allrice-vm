import {
  confirmEmployeePanelAuthoredSkill,
  readEmployeePanelAuthoredSkill,
} from '../../../../../../../../../lib/d-entry/employee-panels-skill-writes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = readEmployeePanelAuthoredSkill;
export const POST = confirmEmployeePanelAuthoredSkill;
