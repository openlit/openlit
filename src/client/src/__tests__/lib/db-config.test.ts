jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    databaseConfig: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
    },
    databaseConfigUser: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    databaseConfigInvitedUser: {
      findMany: jest.fn(),
      create: jest.fn(),
    },
    project: {
      findFirst: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
    connectorInstance: {
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
    telemetrySourceBinding: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    projectEnvironment: {
      upsert: jest.fn(),
    },
  },
}));
jest.mock('@/lib/session', () => ({
  getCurrentUser: jest.fn(),
}));
jest.mock('@/lib/organisation', () => ({
  getCurrentOrganisation: jest.fn(),
  getCurrentProjectForOrganisation: jest.fn(),
}));
jest.mock('../../lib/organisation', () => ({
  getCurrentOrganisation: jest.fn(),
  getCurrentProjectForOrganisation: jest.fn(),
}));
jest.mock('@/utils/asaw', () => jest.fn());
jest.mock('@/constants/messages', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    UNAUTHORIZED_USER: 'Unauthorized',
    DB_CONFIG_INVALID_PORT: 'Port must be a number between 1 and 65535',
    DB_CONFIG_NOT_IN_CURRENT_PROJECT: "Database config doesn't exist in current project",
    CURRENT_DB_CONFIG_SET_SUCCESS: 'Current DB config set successfully!',
  })),
}));
jest.mock('@/utils/error', () => ({
  throwIfError: jest.fn((condition: boolean, msg: string) => {
    if (condition) throw new Error(msg);
  }),
}));
jest.mock('@/lib/platform/clickhouse/helpers', () => ({
  migrateClickhouseConfig: jest.fn(),
}));
jest.mock('@/utils/log', () => ({
  consoleLog: jest.fn(),
}));

import {
  getDBConfigByUser,
  getDBConfigById,
  getDBConfigByIdInternal,
  getDBConfigByIdForUser,
  getDBConfigByIdForBackground,
  getAllDBConfigsInternal,
  upsertDBConfig,
  deleteDBConfig,
  setCurrentDBConfig,
  shareDBConfig,
  moveSharedDBConfigToDBUser,
} from '@/lib/db-config';
import prisma from '@/lib/prisma';
import { getCurrentUser } from '@/lib/session';
import { getCurrentOrganisation, getCurrentProjectForOrganisation } from '../../lib/organisation';
import asaw from '@/utils/asaw';
import { migrateClickhouseConfig } from '@/lib/platform/clickhouse/helpers';

const mockUser = { id: 'u1', email: 'user@example.com' };
const mockOrg = { id: 'org1', name: 'Test Org' };
const mockProject = { id: 'project1', organisationId: 'org1', name: 'Default Project' };
const mockDbConfig = {
  id: 'db1',
  name: 'Test DB',
  host: 'clickhouse.example.com',
  port: '8123',
  username: 'admin',
  password: 'pass',
  database: 'default',
  projectId: 'project1',
  createdByUserId: 'u1',
  createdAt: new Date(),
};

beforeEach(() => {
  jest.clearAllMocks();
  (getCurrentUser as jest.Mock).mockResolvedValue(mockUser);
  (getCurrentOrganisation as jest.Mock).mockResolvedValue(mockOrg);
  (getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(mockProject);
  (prisma.databaseConfigUser.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue(null);
  (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.databaseConfigUser.count as jest.Mock).mockResolvedValue(0);
  (prisma.connectorInstance.upsert as jest.Mock).mockResolvedValue({});
  (prisma.connectorInstance.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
  (prisma.telemetrySourceBinding.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.telemetrySourceBinding.create as jest.Mock).mockResolvedValue({});
  (prisma.projectEnvironment.upsert as jest.Mock).mockResolvedValue({});
});

describe('getDBConfigByUser', () => {
  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(getDBConfigByUser()).rejects.toThrow('Unauthorized');
  });

  it('returns empty array when no db configs', async () => {
    const result = await getDBConfigByUser();
    expect(result).toEqual([]);
  });

  it('returns configs with permissions and isCurrent flag', async () => {
    const mockUserConfig = {
      databaseConfigId: 'db1',
      isCurrent: true,
      databaseConfig: mockDbConfig,
      canEdit: true,
      canDelete: true,
      canShare: false,
    };
    (prisma.databaseConfigUser.findMany as jest.Mock)
      .mockResolvedValueOnce([]) // orphaned configs query
      .mockResolvedValueOnce([mockUserConfig]); // user configs query
    const result = (await getDBConfigByUser()) as any;
    expect(result).toHaveLength(1);
    expect(result[0].isCurrent).toBe(true);
    expect(result[0].permissions.canEdit).toBe(true);
    expect(result[0].permissions.canShare).toBe(false);
  });

  it('returns currentOnly config when currentOnly=true', async () => {
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: mockDbConfig,
    });
    const result = await getDBConfigByUser(true);
    expect(result).toEqual(mockDbConfig);
  });

  it('returns undefined when no current config (currentOnly=true)', async () => {
    const result = await getDBConfigByUser(true);
    expect(result).toBeUndefined();
  });

  it('auto-migrates orphaned configs when project exists', async () => {
    (prisma.databaseConfigUser.findMany as jest.Mock)
      .mockResolvedValueOnce([{ databaseConfigId: 'db-orphan' }]) // orphaned
      .mockResolvedValueOnce([]); // user configs
    (prisma.databaseConfig.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    await getDBConfigByUser();
    expect(prisma.databaseConfig.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { projectId: 'project1' } })
    );
  });

  it('does not auto-migrate when no current org', async () => {
    (getCurrentOrganisation as jest.Mock).mockResolvedValue(null);
    await getDBConfigByUser();
    expect(prisma.databaseConfig.updateMany).not.toHaveBeenCalled();
  });
});

describe('getDBConfigById', () => {
  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(getDBConfigById({ id: 'db1' })).rejects.toThrow('Unauthorized');
  });

  it('returns the db config only when the current user has project-scoped access', async () => {
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: mockDbConfig,
    });
    const result = await getDBConfigById({ id: 'db1' });
    expect(result).toEqual(mockDbConfig);
    expect(prisma.databaseConfigUser.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'u1',
          databaseConfigId: 'db1',
          databaseConfig: { projectId: 'project1' },
        }),
      })
    );
  });

  it('returns null when the user cannot access the config', async () => {
    const result = await getDBConfigById({ id: 'nonexistent' });
    expect(result).toBeNull();
  });
});

describe('getDBConfigByIdInternal', () => {
  it('returns the db config by id without user scoping for trusted internal callers', async () => {
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue(mockDbConfig);
    const result = await getDBConfigByIdInternal({ id: 'db1' });
    expect(result).toEqual(mockDbConfig);
    expect(prisma.databaseConfig.findUnique).toHaveBeenCalledWith({ where: { id: 'db1' } });
  });
});

describe('getDBConfigByIdForBackground', () => {
  it('uses the internal lookup when there is no user session', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue(mockDbConfig);
    const result = await getDBConfigByIdForBackground({ id: 'db1' });
    expect(result).toEqual(mockDbConfig);
    expect(prisma.databaseConfig.findUnique).toHaveBeenCalledWith({ where: { id: 'db1' } });
    expect(prisma.databaseConfigUser.findFirst).not.toHaveBeenCalled();
  });

  it('keeps user and project scoping when a session exists', async () => {
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: mockDbConfig,
    });
    const result = await getDBConfigByIdForBackground({ id: 'db1' });
    expect(result).toEqual(mockDbConfig);
    expect(prisma.databaseConfigUser.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'u1',
          databaseConfigId: 'db1',
        }),
      })
    );
  });
});

describe('getDBConfigByIdForUser', () => {
  it('returns null when the current organisation has no accessible project', async () => {
    (getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(null);
    const result = await getDBConfigByIdForUser({ id: 'db1', userId: 'u1' });
    expect(result).toBeNull();
    expect(prisma.databaseConfigUser.findFirst).not.toHaveBeenCalled();
  });

  it('scopes to orphaned (null-project) configs when there is no current organisation', async () => {
    (getCurrentOrganisation as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: mockDbConfig,
    });

    const result = await getDBConfigByIdForUser({ id: 'db1', userId: 'u1' });

    expect(result).toEqual(mockDbConfig);
    expect(getCurrentProjectForOrganisation).not.toHaveBeenCalled();
    expect(prisma.databaseConfigUser.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ databaseConfig: { projectId: null } }),
      })
    );
  });

  it('filters explicit db config access by user and current project', async () => {
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: mockDbConfig,
    });

    const result = await getDBConfigByIdForUser({ id: 'db1', userId: 'u1' });

    expect(result).toEqual(mockDbConfig);
    expect(prisma.databaseConfigUser.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'u1',
          databaseConfigId: 'db1',
          databaseConfig: { projectId: 'project1' },
        }),
      })
    );
  });
});

describe('getAllDBConfigsInternal', () => {
  it('returns every database config id across organisations, oldest first', async () => {
    (prisma.databaseConfig.findMany as jest.Mock).mockResolvedValue([{ id: 'db-org1' }, { id: 'db-org2' }]);
    const result = await getAllDBConfigsInternal();
    expect(result).toEqual([{ id: 'db-org1' }, { id: 'db-org2' }]);
    expect(prisma.databaseConfig.findMany).toHaveBeenCalledWith({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
  });
});

describe('upsertDBConfig', () => {
  const validConfig = {
    name: 'My DB',
    username: 'admin',
    host: 'clickhouse.example.com',
    port: '8123',
    database: 'default',
  };

  it('throws when name is missing', async () => {
    await expect(
      upsertDBConfig({ username: 'a', host: 'b', port: '1', database: 'd' })
    ).rejects.toThrow('No name provided');
  });

  it('throws when username is missing', async () => {
    await expect(
      upsertDBConfig({ name: 'a', host: 'b', port: '1', database: 'd' })
    ).rejects.toThrow('No username provided');
  });

  it('throws when host is missing', async () => {
    await expect(
      upsertDBConfig({ name: 'a', username: 'b', port: '1', database: 'd' })
    ).rejects.toThrow('No host provided');
  });

  it('throws when port is missing', async () => {
    await expect(
      upsertDBConfig({ name: 'a', username: 'b', host: 'c', database: 'd' })
    ).rejects.toThrow('No port provided');
  });

  it.each(['99999', '0', 'abc', '1e3', ' 8123'])(
    'rejects the unusable port %j',
    async (port) => {
      await expect(upsertDBConfig({ ...validConfig, port })).rejects.toThrow(
        'Port must be a number between 1 and 65535'
      );
    }
  );

  it('throws when database is missing', async () => {
    await expect(
      upsertDBConfig({ name: 'a', username: 'b', host: 'c', port: '1' })
    ).rejects.toThrow('No database provided');
  });

  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(upsertDBConfig(validConfig)).rejects.toThrow('Unauthorized');
  });

  it('throws when db name already exists', async () => {
    (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue({ id: 'other-db' });
    await expect(upsertDBConfig(validConfig)).rejects.toThrow('DB config Name already exists');
  });

  it('throws when the host fails SSRF validation', async () => {
    await expect(
      upsertDBConfig({ ...validConfig, host: 'http://evil.example.com' })
    ).rejects.toThrow('Host must not contain a URL scheme');
  });

  it('coerces a numeric port to a string before persisting', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([null, { id: 'new-db', projectId: 'project1' }]);
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: 'project1' });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await upsertDBConfig({ ...validConfig, port: 8123 as any });
    expect(result).toBe('Added db details successfully');
  });

  it('creates new config with project (project upsert path)', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([null, { id: 'new-db', projectId: 'project1' }]);
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: 'project1' });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await upsertDBConfig(validConfig);
    expect(result).toBe('Added db details successfully');
    expect(migrateClickhouseConfig).toHaveBeenCalledWith('new-db');
  });

  it('creates config without project (no-project create path)', async () => {
    (getCurrentOrganisation as jest.Mock).mockResolvedValue(null);
    (getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfig.findFirst as jest.Mock)
      .mockResolvedValueOnce(null) // name uniqueness check
      .mockResolvedValueOnce(null); // check if existing (no-project path)
    (prisma.databaseConfig.create as jest.Mock).mockResolvedValue({ id: 'new-db' });
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: null });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await upsertDBConfig(validConfig);
    expect(result).toBe('Added db details successfully');
    expect(prisma.databaseConfig.create).toHaveBeenCalled();
  });

  it('updates existing config without project (no-project update path)', async () => {
    (getCurrentOrganisation as jest.Mock).mockResolvedValue(null);
    (getCurrentProjectForOrganisation as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfig.findFirst as jest.Mock)
      .mockResolvedValueOnce(null) // name uniqueness check
      .mockResolvedValueOnce({ id: 'existing-db' }); // existing no-project config
    (prisma.databaseConfig.update as jest.Mock).mockResolvedValue({ id: 'existing-db' });
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: null });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await upsertDBConfig(validConfig);
    expect(result).toBe('Added db details successfully');
    expect(prisma.databaseConfig.update).toHaveBeenCalled();
  });

  it('updates config when id is provided', async () => {
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canEdit: true, canDelete: true, canShare: true }]) // checkPermissionForDbAction
      .mockResolvedValueOnce([null, { id: 'db1' }]); // upsert with id

    const result = await upsertDBConfig(validConfig, 'db1');
    expect(result).toBe('Updated db details successfully');
  });

  it('throws when upsert fails', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([new Error('DB error'), null]);
    await expect(upsertDBConfig(validConfig)).rejects.toThrow('DB error');
  });

  it('does not fail the save when environment binding projection throws', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([null, { id: 'new-db', projectId: 'project1' }]);
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: 'project1' });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});
    (prisma.telemetrySourceBinding.findUnique as jest.Mock).mockRejectedValue(
      new Error('binding table missing')
    );
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await upsertDBConfig(validConfig);
    expect(result).toBe('Added db details successfully');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[connectors] ClickHouse signal binding projection failed',
      expect.objectContaining({ databaseConfigId: 'new-db' })
    );
    consoleErrorSpy.mockRestore();
  });

  it('does not fail the save when connector projection throws', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([null, { id: 'new-db', projectId: 'project1' }]);
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: 'project1' });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});
    (prisma.connectorInstance.upsert as jest.Mock).mockRejectedValue(
      new Error('connector table missing')
    );
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await upsertDBConfig(validConfig);
    expect(result).toBe('Added db details successfully');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[connectors] ClickHouse connector projection failed',
      expect.objectContaining({ databaseConfigId: 'new-db' })
    );
    consoleErrorSpy.mockRestore();
  });

  it('throws when user lacks edit permission (covers line 509 in checkPermissionForDbAction)', async () => {
    // checkPermissionForDbAction(userId, id, "EDIT") internally calls asaw(prisma.findFirst)
    // mock that inner asaw to return a config with canEdit=false
    (asaw as jest.Mock).mockResolvedValueOnce([null, { canEdit: false, canDelete: true, canShare: true }]);
    await expect(upsertDBConfig(validConfig, 'db1')).rejects.toThrow(
      "User doesn't have permission to edit the database config"
    );
  });
});

describe('deleteDBConfig', () => {
  beforeEach(() => {
    (asaw as jest.Mock).mockResolvedValue([null, { canDelete: true }]);
    (prisma.databaseConfigUser.delete as jest.Mock).mockResolvedValue({});
    (prisma.databaseConfig.delete as jest.Mock).mockResolvedValue({});
  });

  it('deletes the db config and user link', async () => {
    const result = await deleteDBConfig('db1');
    expect(result).toBe('Deleted successfully!');
    expect(prisma.databaseConfig.delete).toHaveBeenCalledWith({ where: { id: 'db1' } });
  });

  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(deleteDBConfig('db1')).rejects.toThrow('Unauthorized');
  });

  it('throws when user lacks delete permission', async () => {
    (asaw as jest.Mock).mockResolvedValue([null, { canDelete: false }]);
    await expect(deleteDBConfig('db1')).rejects.toThrow(
      "User doesn't have permission to delete the database config"
    );
  });

  it('throws when db config not found', async () => {
    (asaw as jest.Mock).mockResolvedValue([null, null]);
    await expect(deleteDBConfig('nonexistent')).rejects.toThrow(
      "Database config doesn't exist"
    );
  });

  it('throws when checkPermission returns error', async () => {
    (asaw as jest.Mock).mockResolvedValue(['Permission error', null]);
    await expect(deleteDBConfig('db1')).rejects.toThrow('Permission error');
  });
});

describe('setCurrentDBConfig', () => {
  it('sets a new current db config (unsets old current)', async () => {
    (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue({ id: 'new-db' });
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfig: { id: 'old-db' },
    });
    (prisma.databaseConfigUser.update as jest.Mock).mockResolvedValue({});

    const result = await setCurrentDBConfig('new-db');
    expect(result).toBe('Current DB config set successfully!');
    expect(prisma.databaseConfigUser.update).toHaveBeenCalledTimes(2);
  });

  it('sets current db config when no existing current', async () => {
    (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue({ id: 'new-db' });
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfigUser.update as jest.Mock).mockResolvedValue({});

    const result = await setCurrentDBConfig('new-db');
    expect(result).toBe('Current DB config set successfully!');
    expect(prisma.databaseConfigUser.update).toHaveBeenCalledTimes(1);
  });

  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(setCurrentDBConfig('db1')).rejects.toThrow('Unauthorized');
  });

  it('scopes to orphaned configs when there is no current organisation', async () => {
    (getCurrentOrganisation as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue({ id: 'new-db' });
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfigUser.update as jest.Mock).mockResolvedValue({});

    const result = await setCurrentDBConfig('new-db');
    expect(result).toBe('Current DB config set successfully!');
    expect(getCurrentProjectForOrganisation).not.toHaveBeenCalled();
    expect(prisma.databaseConfig.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'new-db', projectId: null } })
    );
  });

  it('rejects configs outside the current project', async () => {
    (prisma.databaseConfig.findFirst as jest.Mock).mockResolvedValue(null);

    await expect(setCurrentDBConfig('other-project-db')).rejects.toThrow(
      "Database config doesn't exist in current project"
    );
  });
});

describe('shareDBConfig', () => {
  it('throws when no id or empty shareArray', async () => {
    await expect(shareDBConfig({ id: '', shareArray: [] })).rejects.toThrow(
      'No user to share!'
    );
  });

  it('throws when user is not authenticated', async () => {
    (getCurrentUser as jest.Mock).mockResolvedValue(null);
    await expect(
      shareDBConfig({ id: 'db1', shareArray: [{ email: 'a@b.com' }] })
    ).rejects.toThrow('Unauthorized');
  });

  it('shares with existing user who has no access', async () => {
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canShare: true, canEdit: true, canDelete: true }]) // checkPermissionForDbAction
      .mockResolvedValueOnce([null, { id: 'u2', email: 'other@example.com' }]) // user.findUnique
      .mockResolvedValueOnce([null, null]); // databaseConfigUser.findFirst (no existing)
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: null });
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await shareDBConfig({
      id: 'db1',
      shareArray: [{ email: 'other@example.com' }],
    });
    expect(result).toHaveLength(1);
    expect(result[0][1]).toEqual({ success: true });
  });

  it('clamps granted permissions to the sharer\'s own for an existing user', async () => {
    // Sharer holds only canShare — not canEdit/canDelete — yet requests to grant
    // full edit/delete. The stored grant must be clamped to what the sharer
    // holds, otherwise a re-share-only user could escalate to edit and redirect
    // the ClickHouse host to steal the stored password.
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canShare: true, canEdit: false, canDelete: false }]) // checkPermissionForDbAction
      .mockResolvedValueOnce([null, { id: 'u2', email: 'other@example.com' }]) // user.findUnique
      .mockResolvedValueOnce([null, null]); // databaseConfigUser.findFirst (no existing)
    (prisma.databaseConfig.findUnique as jest.Mock).mockResolvedValue({ projectId: null });
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.databaseConfigUser.create as jest.Mock).mockResolvedValue({});

    const result = await shareDBConfig({
      id: 'db1',
      shareArray: [
        {
          email: 'other@example.com',
          permissions: { canShare: true, canEdit: true, canDelete: true },
        },
      ],
    });

    expect(result[0][1]).toEqual({ success: true });
    expect(prisma.databaseConfigUser.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          canEdit: false,
          canDelete: false,
          canShare: true,
        }),
      })
    );
  });

  it('returns error when user already has access', async () => {
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canShare: true }]) // checkPermissionForDbAction
      .mockResolvedValueOnce([null, { id: 'u2' }]) // user.findUnique
      .mockResolvedValueOnce([null, { id: 'existing-link' }]); // already has access

    const result = await shareDBConfig({
      id: 'db1',
      shareArray: [{ email: 'other@example.com' }],
    });
    expect(result[0][0]).toContain('Already shared');
    expect(result[0][1]).toEqual({ success: false });
  });

  it('creates invitation for non-existing user', async () => {
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canShare: true, canEdit: true, canDelete: true }]) // checkPermissionForDbAction
      .mockResolvedValueOnce([null, null]) // user.findUnique (not found)
      .mockResolvedValueOnce([null, {}]); // databaseConfigInvitedUser.create

    const result = await shareDBConfig({
      id: 'db1',
      shareArray: [{ email: 'new@example.com' }],
    });
    expect(result[0][1]).toEqual({ success: true });
  });

  it('returns failure when invitation create fails', async () => {
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, { canShare: true, canEdit: false, canDelete: false }])
      .mockResolvedValueOnce([null, null]) // user not found
      .mockResolvedValueOnce(['Create failed', null]); // invitation create error

    const result = await shareDBConfig({
      id: 'db1',
      shareArray: [{ email: 'new@example.com' }],
    });
    expect(result[0][1]).toEqual({ success: false });
  });

  it('throws when user lacks share permission', async () => {
    (asaw as jest.Mock).mockResolvedValueOnce([null, { canShare: false }]);

    await expect(
      shareDBConfig({ id: 'db1', shareArray: [{ email: 'new@example.com' }] })
    ).rejects.toThrow("User doesn't have permission to share the database config");
  });
});

describe('moveSharedDBConfigToDBUser', () => {
  it('returns early when error from findMany', async () => {
    (asaw as jest.Mock).mockResolvedValue(['DB error', null]);
    const result = await moveSharedDBConfigToDBUser('user@example.com', 'u1');
    expect(result).toBeUndefined();
  });

  it('returns early when no shared configs', async () => {
    (asaw as jest.Mock).mockResolvedValue([null, []]);
    const result = await moveSharedDBConfigToDBUser('user@example.com', 'u1');
    expect(result).toBeUndefined();
  });

  it('creates user entries from shared configs (has current config)', async () => {
    const sharedConfigs = [
      { databaseConfigId: 'db1', canDelete: false, canEdit: false, canShare: false },
    ];
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, sharedConfigs])
      .mockResolvedValueOnce([null, {}]); // createMany
    (prisma.databaseConfigUser.count as jest.Mock).mockResolvedValue(1); // has current

    await moveSharedDBConfigToDBUser('user@example.com', 'u1');
    expect(asaw).toHaveBeenCalledTimes(2);
  });

  it('sets first db config as current when user has no current', async () => {
    const sharedConfigs = [
      { databaseConfigId: 'db1', canDelete: false, canEdit: false, canShare: false },
    ];
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, sharedConfigs])
      .mockResolvedValueOnce([null, {}]); // createMany
    (prisma.databaseConfigUser.count as jest.Mock).mockResolvedValue(0); // no current
    (prisma.databaseConfigUser.findFirst as jest.Mock).mockResolvedValue({
      databaseConfigId: 'db1',
    });
    (prisma.databaseConfigUser.update as jest.Mock).mockResolvedValue({});

    await moveSharedDBConfigToDBUser('user@example.com', 'u1');
    expect(prisma.databaseConfigUser.update).toHaveBeenCalled();
  });
});
