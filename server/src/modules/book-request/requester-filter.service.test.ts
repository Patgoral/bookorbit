import { Permission } from '@bookorbit/types';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { BookChangesService } from '../../common/book-changes/book-changes.service';
import { JumpBucketsCache } from '../book/jump-buckets-cache.service';
import { RequesterFilterService } from './requester-filter.service';
import { AssignBookRequesterDto } from './dto/assign-book-requester.dto';

function makeService(setting: string | null) {
  const settings = { getValue: vi.fn().mockResolvedValue(setting), setValue: vi.fn().mockResolvedValue(undefined) };
  const libraries = { findAccessibleLibraryIds: vi.fn().mockResolvedValue([7]), verifyAccessLevel: vi.fn().mockResolvedValue(undefined) };
  const requests = {
    findBookRequesterOptions: vi.fn().mockResolvedValue([]),
    findBooksForRequesterAssignment: vi.fn().mockResolvedValue([
      { id: 11, libraryId: 7 },
      { id: 12, libraryId: 7 },
    ]),
    requesterExists: vi.fn().mockResolvedValue(true),
    addBookRequester: vi.fn().mockResolvedValue(1),
  };
  const bookChanges = { notify: vi.fn() };
  return {
    service: new RequesterFilterService(settings as never, libraries as never, requests as never, bookChanges as never),
    settings,
    libraries,
    requests,
    bookChanges,
  };
}

describe('RequesterFilterService', () => {
  it('clears cached navigation when requester visibility is disabled', async () => {
    const changes = new BookChangesService();
    const cache = new JumpBucketsCache(changes);
    cache.onModuleInit();
    const load = vi.fn().mockResolvedValueOnce('before').mockResolvedValueOnce('after');
    const settings = { setValue: vi.fn().mockResolvedValue(undefined) };
    const service = new RequesterFilterService(settings as never, {} as never, {} as never, changes);

    await expect(cache.get(7, 'requester', load)).resolves.toBe('before');
    await service.update(false);
    await expect(cache.get(7, 'requester', load)).resolves.toBe('after');
    expect(load).toHaveBeenCalledTimes(2);
    cache.onModuleDestroy();
  });

  it('invalidates cached book queries after changing requester visibility', async () => {
    const { service, settings, bookChanges } = makeService(null);
    await expect(service.update(false)).resolves.toEqual({ enabled: false });
    expect(settings.setValue).toHaveBeenCalledWith('allow_filter_other_requesters', 'false');
    expect(bookChanges.notify).toHaveBeenCalledExactlyOnceWith({ everyone: true });
    expect(settings.setValue.mock.invocationCallOrder[0]).toBeLessThan(bookChanges.notify.mock.invocationCallOrder[0]!);
  });

  it('does not invalidate cached book queries when saving visibility fails', async () => {
    const { service, settings, bookChanges } = makeService(null);
    settings.setValue.mockRejectedValue(new Error('database unavailable'));
    await expect(service.update(false)).rejects.toThrow('database unavailable');
    expect(bookChanges.notify).not.toHaveBeenCalled();
  });

  it('validates requester assignment size and identifiers', async () => {
    expect(await validate(plainToInstance(AssignBookRequesterDto, { bookIds: [1, 2], userId: 7 }))).toHaveLength(0);
    expect(
      (await validate(plainToInstance(AssignBookRequesterDto, { bookIds: Array.from({ length: 1001 }, (_, index) => index + 1), userId: 7 }))).length,
    ).toBeGreaterThan(0);
    expect((await validate(plainToInstance(AssignBookRequesterDto, { bookIds: [1, 1], userId: 0 }))).length).toBeGreaterThan(0);
  });
  it('does not expose other users when the setting is disabled', async () => {
    const { service, libraries, requests } = makeService(null);
    const user = { id: 1, isSuperuser: false, permissions: [], contentFilters: {} };
    await expect(service.options(user as never, null)).resolves.toEqual({ enabled: false, maySeeOthers: false, requesters: [] });
    expect(libraries.findAccessibleLibraryIds).not.toHaveBeenCalled();
    expect(requests.findBookRequesterOptions).toHaveBeenCalledWith(null, [], user.contentFilters);
  });

  it.each([
    { setting: 'true', isSuperuser: false, permissions: [] },
    { setting: null, isSuperuser: true, permissions: [] },
    { setting: null, isSuperuser: false, permissions: [Permission.ManageAppSettings] },
  ])('permits authorized users and restricts options to accessible libraries', async ({ setting, isSuperuser, permissions }) => {
    const { service, libraries, requests } = makeService(setting);
    const user = { id: 1, isSuperuser, permissions, contentFilters: {} };
    const result = await service.options(user as never, 'sam');
    expect(result.maySeeOthers).toBe(true);
    expect(libraries.findAccessibleLibraryIds).toHaveBeenCalledWith(user);
    expect(requests.findBookRequesterOptions).toHaveBeenCalledWith('sam', [7], isSuperuser ? undefined : user.contentFilters);
  });

  it('adds a requester to selected books after checking editor access once per library', async () => {
    const { service, libraries, requests, bookChanges } = makeService(null);
    const user = { id: 1, isSuperuser: false, permissions: [Permission.ManageAppSettings], contentFilters: {} };
    await expect(service.assign([11, 12], 9, user as never)).resolves.toEqual({ added: 1 });
    expect(requests.findBooksForRequesterAssignment).toHaveBeenCalledWith([11, 12], user.contentFilters);
    expect(libraries.verifyAccessLevel).toHaveBeenCalledExactlyOnceWith(user, 7, 'editor');
    expect(requests.addBookRequester).toHaveBeenCalledWith([11, 12], 9);
    expect(bookChanges.notify).toHaveBeenCalledWith({ bookIds: [11, 12] });
  });

  it('rejects inaccessible books and missing users without writing', async () => {
    const { service, requests } = makeService(null);
    requests.findBooksForRequesterAssignment.mockResolvedValue([{ id: 11, libraryId: 7 }]);
    await expect(service.assign([11, 12], 9, { id: 1, isSuperuser: false, contentFilters: {} } as never)).rejects.toBeInstanceOf(NotFoundException);
    expect(requests.addBookRequester).not.toHaveBeenCalled();
  });

  it('does not write when the actor lacks editor access', async () => {
    const { service, libraries, requests } = makeService(null);
    libraries.verifyAccessLevel.mockRejectedValue(new ForbiddenException());
    await expect(service.assign([11, 12], 9, { id: 1, isSuperuser: false, contentFilters: {} } as never)).rejects.toBeInstanceOf(ForbiddenException);
    expect(requests.addBookRequester).not.toHaveBeenCalled();
  });
});
