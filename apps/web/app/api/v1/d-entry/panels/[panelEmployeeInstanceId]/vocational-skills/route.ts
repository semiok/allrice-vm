import {
  manageVocationalSkills,
  readVocationalSkills,
} from '../../../../../../../lib/d-entry/employee-panels-skill-writes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = readVocationalSkills;
export const HEAD = readVocationalSkills;
export const POST = manageVocationalSkills;
