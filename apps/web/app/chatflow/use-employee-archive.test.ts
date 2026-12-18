import { EmployeeInstanceSchema } from '@allrice/contracts';
import { expect, it, vi } from 'vitest';
import { readEmployeeArchiveHistory } from './use-employee-archive';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const timestamp = '2026-12-03T00:00:00.000Z';
const source = { kind: 'tenant_version', employeeVersionId: id(9) };
function employee(n: number, archivedAt: string | null = timestamp) {
  return EmployeeInstanceSchema.parse({
    id: id(n),
    assignmentId: id(n),
    organizationId: id(1),
    workspaceId: id(2),
    ownerId: id(3),
    kind: 'custom',
    revision: 2,
    profile: { name: 'Synthetic employee' },
    creationSource: source,
    source,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt,
  });
}

it('follows the history cursor past a full page with no restorable employees', async () => {
  const withdrawn = Array.from({ length: 100 }, (_, index) =>
    employee(199 - index),
  );
  const cursor = withdrawn.at(-1)!.id;
  const restorable = employee(8);
  const active = employee(7, null);
  const fetchPage = vi
    .fn<(beforeId: string | null) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({
        instances: withdrawn,
        nextBeforeId: cursor,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        instances: [restorable, active],
        restorableInstances: [restorable, active],
        nextBeforeId: null,
      }),
    );
  const history = await readEmployeeArchiveHistory(
    fetchPage,
    EmployeeInstanceSchema.parse,
    new AbortController().signal,
  );
  expect(fetchPage.mock.calls).toEqual([[null], [cursor]]);
  expect([...history.instances.values()]).toEqual([
    ...withdrawn,
    restorable,
    active,
  ]);
  expect([...history.restorableInstanceIds]).toEqual([restorable.id]);
});

it('uses the final scope-wide eligibility for employees from any history page', async () => {
  const firstBeforeArchive = employee(9, null);
  const first = { ...employee(9), revision: firstBeforeArchive.revision + 1 };
  const withdrawn = employee(10);
  const second = employee(8);
  const fetchPage = vi
    .fn<(beforeId: string | null) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({
        instances: [withdrawn, firstBeforeArchive],
        restorableInstances: [withdrawn],
        nextBeforeId: first.id,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        instances: [second],
        restorableInstances: [first],
        nextBeforeId: null,
      }),
    );
  const history = await readEmployeeArchiveHistory(
    fetchPage,
    EmployeeInstanceSchema.parse,
    new AbortController().signal,
  );
  expect([...history.instances.values()]).toEqual([withdrawn, first, second]);
  expect([...history.restorableInstanceIds]).toEqual([first.id]);
});

it('keeps the old history envelope readable without offering restoration', async () => {
  const archived = employee(8);
  const history = await readEmployeeArchiveHistory(
    async () => Response.json({ instances: [archived], nextBeforeId: null }),
    EmployeeInstanceSchema.parse,
    new AbortController().signal,
  );
  expect(history.instances.get(archived.id)).toEqual(archived);
  expect(history.restorableInstanceIds.size).toBe(0);
});

it.each([403, 404])(
  'discards earlier history pages when a later page returns %i',
  async (status) => {
    const archived = employee(8);
    const fetchPage = vi
      .fn<(beforeId: string | null) => Promise<Response>>()
      .mockResolvedValueOnce(
        Response.json({ instances: [archived], nextBeforeId: archived.id }),
      )
      .mockResolvedValueOnce(Response.json({}, { status }));

    await expect(
      readEmployeeArchiveHistory(
        fetchPage,
        EmployeeInstanceSchema.parse,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ status });
    expect(fetchPage.mock.calls).toEqual([[null], [archived.id]]);
  },
);

it('ignores an authentication response that arrived after the history read was cancelled', async () => {
  const controller = new AbortController();
  const onAuthenticationRequired = vi.fn();
  const fetchPage = vi.fn(async () => {
    controller.abort();
    return Response.json({}, { status: 401 });
  });

  await expect(
    readEmployeeArchiveHistory(
      fetchPage,
      EmployeeInstanceSchema.parse,
      controller.signal,
      onAuthenticationRequired,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetchPage).toHaveBeenCalledExactlyOnceWith(null);
  expect(onAuthenticationRequired).not.toHaveBeenCalled();
});
