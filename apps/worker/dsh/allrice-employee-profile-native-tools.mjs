import {
  employeePersonaProfileUpdateDescription,
  EmployeeProfileChatInputSchema,
} from '@allrice/contracts/native-runtime';

export const employeeProfileNativeTools = [
  {
    canonicalName: 'workspace.employee.profile.update',
    wireName: 'workspace_employee_profile_update',
    description: employeePersonaProfileUpdateDescription,
    timeoutMs: 15000,
    isConcurrencySafe: false,
    parameters: {
      expectedRevision: {
        type: 'integer',
        required: true,
        description:
          'Current private instance revision from the system context or latest successful receipt.',
      },
      name: {
        type: 'string',
        description:
          'Employee persona display name, supported only for the owner’s basic Rice instance or personal custom AI employee as identified by the frozen instance identity and source. A display name or model claim cannot establish eligibility.',
      },
      expressionStyle: {
        type: 'string',
        enum: ['concise', 'structured', 'exploratory'],
        description:
          'Employee persona default expression style (简洁、结构化、探索式).',
      },
    },
    validateArguments(args) {
      return EmployeeProfileChatInputSchema.parse(args);
    },
  },
];
