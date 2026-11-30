import {
  removeEmployeePanelWorkflow,
  setEmployeePanelWorkflowActivation,
} from '../../../../../../../../../lib/d-entry/employee-capability-workflows';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const DELETE = removeEmployeePanelWorkflow;
export const PATCH = setEmployeePanelWorkflowActivation;
