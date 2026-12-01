import { expect, it } from 'vitest';
import {
  accountDirectoryPath,
  accountDirectoryRequest,
} from './account-workspace-sidebar.js';

const cwd = '/work/employees/1234';

it('resolves the stock directory picker within the authorized Session root', () => {
  expect(accountDirectoryPath(cwd, cwd)).toBe('');
  expect(accountDirectoryPath(cwd, cwd + '/')).toBe('');
  expect(accountDirectoryPath(cwd, cwd + '/nested')).toBe('nested');
  expect(accountDirectoryPath(cwd, 'nested/<报告>')).toBe('nested/<报告>');
});

it.each([
  '/work/employees/12345',
  '/work/employees/other',
  '/var/lib/allrice/host-private',
  cwd + '/nested/../../other',
  cwd + '/nested/../same',
  cwd + '//folder',
  '../other',
  'folder//child',
  'folder/../same',
  'folder/!.\n',
])('denies ambiguous or unauthorized path %j', (path) => {
  expect(() => accountDirectoryPath(cwd, path)).toThrow();
});

it('accepts only the native public Session lookup arguments', () => {
  expect(
    accountDirectoryRequest.safeParse({
      args: { workspaceFileScopeId: 'session', path: '', cwd },
    }).success,
  ).toBe(false);
  expect(
    accountDirectoryRequest.safeParse({
      args: { workspaceFileScopeId: 'session', path: cwd },
    }).success,
  ).toBe(true);
});
