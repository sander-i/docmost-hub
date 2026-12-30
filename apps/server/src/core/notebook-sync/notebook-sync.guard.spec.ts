import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { NotebookSyncGuard } from './notebook-sync.guard';

function createContext(request: any): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as any;
}

function createGuard(token: string | undefined) {
  const environmentService = {
    getNotebookSyncToken: jest.fn().mockReturnValue(token),
  } as any;
  return {
    guard: new NotebookSyncGuard(environmentService),
    environmentService,
  };
}

function requestWithAuthorization(authorization?: string) {
  return {
    headers: authorization === undefined ? {} : { authorization },
  };
}

describe('NotebookSyncGuard', () => {
  it('throws ServiceUnavailableException when the token is not configured', () => {
    const { guard } = createGuard(undefined);

    expect(() =>
      guard.canActivate(createContext(requestWithAuthorization('Bearer test'))),
    ).toThrow(ServiceUnavailableException);
    expect(() =>
      guard.canActivate(createContext(requestWithAuthorization('Bearer test'))),
    ).toThrow('Notebook sync is not configured');
  });

  it.each(['', '   '])(
    'throws ServiceUnavailableException when the token is blank (%p)',
    (token) => {
      const { guard } = createGuard(token);

      expect(() =>
        guard.canActivate(
          createContext(requestWithAuthorization('Bearer test')),
        ),
      ).toThrow('Notebook sync is not configured');
    },
  );

  it('throws UnauthorizedException when the authorization header is missing', () => {
    const { guard } = createGuard('secret-token');

    expect(() =>
      guard.canActivate(createContext(requestWithAuthorization())),
    ).toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the scheme is not Bearer', () => {
    const { guard } = createGuard('secret-token');

    expect(() =>
      guard.canActivate(
        createContext(requestWithAuthorization('Basic secret-token')),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when the token is wrong', () => {
    const { guard } = createGuard('secret-token');

    expect(() =>
      guard.canActivate(
        createContext(requestWithAuthorization('Bearer wrong-token')),
      ),
    ).toThrow('Invalid notebook sync token');
  });

  it('returns true for a matching Bearer token', () => {
    const { guard } = createGuard('secret-token');

    expect(
      guard.canActivate(
        createContext(requestWithAuthorization('Bearer secret-token')),
      ),
    ).toBe(true);
  });

  it('accepts a case-insensitive Bearer scheme and surrounding whitespace', () => {
    const { guard } = createGuard('secret-token');

    expect(
      guard.canActivate(
        createContext(requestWithAuthorization('  bearer   secret-token  ')),
      ),
    ).toBe(true);
  });

  it('reads the Authorization header when the request map uses a different case', () => {
    const { guard } = createGuard('secret-token');

    expect(
      guard.canActivate(
        createContext({
          headers: { Authorization: 'Bearer secret-token' },
        }),
      ),
    ).toBe(true);
  });
});
